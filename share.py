"""Shared galleries: send friends a link to a group of photos (a trip, an event).

A gallery is a list of photos: the photos of an album or tag (optionally only the starred ones),
plus photos added by hand, minus photos taken out. Putting it online builds a small static site
(every online gallery, each under its own secret address) and deploys it to Cloudflare as a Worker
with static assets, on the free plan. Friends get phone-friendly pictures, the full-size file on
request, a "photos of me" filter and a zip of everything.

What stays on this Mac: shares.json in Application Support (galleries, who they went to, what is
online). Everything under Caches/Lightbox/share can be thrown away and is rebuilt on the next publish.
"""
import json
import os
import re
import secrets
import shutil
import subprocess
import threading
import time
import traceback
import urllib.error
import urllib.parse
import urllib.request
import zlib

app = None          # the server module, set by server.py before anything here runs

WORKER = "lightbox-share"
ZIP_PART = 40       # photos per zip download, so one download never asks Cloudflare for more than 50 files
MAX_FILES = 19500   # Cloudflare's free plan serves at most 20,000 files per Worker
MAX_FILE = 25 * 1024 * 1024
WEB = 2048          # long side of the phone-friendly copy
API = "https://api.cloudflare.com/client/v4"
GALLERY_SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "gallery")

SHARES = {"galleries": [], "cloud": {}}
SLOCK = threading.RLock()
JOB = {"status": "idle", "id": None, "message": "", "done": 0, "total": 0, "url": None, "need": None}
LOGIN = {"status": "idle", "message": ""}


def paths():
    base = os.path.join(app.CACHE, "share")
    return {
        "file": os.path.join(app.SUPPORT, "shares.json"),
        "renders": os.path.join(base, "renders"),
        "site": os.path.join(base, "site"),
        "tools": os.path.join(app.CACHE, "tools", "wrangler"),
    }


def load():
    SHARES.update(app.load_json(paths()["file"], {}))
    SHARES.setdefault("galleries", [])
    SHARES.setdefault("cloud", {})
    SHARES.setdefault("myName", "")    # what friends see for photos tagged "me"


def save():
    app.save_json(paths()["file"], SHARES)


def find(gid):
    g = next((g for g in SHARES["galleries"] if g["id"] == gid), None)
    if not g:
        raise ValueError("That gallery doesn't exist any more")
    return g


def base_url():
    sub = SHARES["cloud"].get("subdomain")
    return f"https://{WORKER}.{sub}.workers.dev" if sub else None


def link(g):
    u = base_url()
    return f"{u}/g/{g['id']}/" if u and g.get("online") else None


# ---------------------------------------------------------------- which photos are in a gallery

def tag_family(tag):
    """The tag and every tag inside it (USA holds New York holds Brooklyn)."""
    out, todo = set(), [tag]
    while todo:
        t = todo.pop()
        if t in out:
            continue
        out.add(t)
        todo += app.STATE["tagGroups"].get(t, [])
        if t == app.PEOPLE:     # people covers everyone with a name too
            todo += sorted(app.person_tags())
    return out


def photo_day(e):
    """The day a photo was taken, trusting the month folder's year when the camera clock was a year off."""
    d = e.get("date")
    if not d:
        return ""
    day = d[:10]
    m = app.month_of(e["rel"])
    if m:
        y, mo = m.split("/")
        if mo.lower() == app.MONTHS[int(day[5:7]) - 1]:
            return y + day[4:]
    return day


def members(g):
    """Photo entries in the gallery, in the order they were taken. Call with app.LOCK held."""
    src = g.get("source") or {}
    fam = None
    if src.get("kind") == "album":
        fam = set(app.album_family(src["key"])) if src["key"] in app.STATE["albums"] else set()
    elif src.get("kind") == "tag":
        fam = tag_family(src["key"])
    added, removed = set(g.get("added", [])), set(g.get("removed", []))
    out = []
    for e in app.INDEX.values():
        if e["id"] in removed:
            continue
        ok = e["id"] in added
        if not ok and fam is not None:
            have = e["albums"] if src["kind"] == "album" else e["tags"]
            ok = bool(fam & set(have)) and e["rating"] >= max(g.get("minRating", 0), 0)
        if ok:
            out.append(e)
    out.sort(key=lambda e: (photo_day(e) + (e.get("date") or "")[10:] or "9", e["name"]))
    return out


def looks(ids):
    """A short fingerprint per photo of everything friends see: the picture itself (crop, turn, date)
    and the names, places and scenes on it. Caller holds app.LOCK."""
    shown = set(app.people_names())
    for c in app.STATE["tagCategories"]:
        if c["name"] in ("Places", "Scenes"):
            shown.update(c["tags"])
    out = {}
    for i in ids:
        e = app.INDEX.get(i)
        if e:
            s = app.thumb_key(e) + "|" + ",".join(sorted(t for t in e["tags"] if t in shown))
            out[i] = format(zlib.crc32(s.encode()), "x")
    return out


def client_state():
    # no SLOCK here: full_state calls this holding app.LOCK, and publishing takes SLOCK then app.LOCK
    gs = json.loads(json.dumps(SHARES["galleries"]))
    for g in gs:
        g["url"] = link(g)
        on = g.get("online") or {}
        was = on.pop("look", None) or {}
        now = looks([i for i in on.get("ids", []) if i in was]) if was else {}
        # photos already online that you've since retagged, renamed people on, cropped or turned
        g["edited"] = sum(1 for i, v in now.items() if was.get(i) != v)
    return {"galleries": gs, "base": base_url(), "job": dict(JOB), "myName": SHARES.get("myName", "")}


# ---------------------------------------------------------------- editing galleries

def clean(s, n=200):
    return re.sub(r"\s+", " ", str(s or "")).strip()[:n]


def op(action, b):
    with SLOCK:
        if action == "create":
            title = clean(b.get("title")) or "Photos"
            src = b.get("source")
            if src and src.get("kind") not in ("album", "tag"):
                src = None
            g = {
                "id": secrets.token_urlsafe(16), "title": title, "note": (b.get("note") or "").strip()[:2000],
                "created": time.strftime("%Y-%m-%d %H:%M:%S"), "source": src, "minRating": 0,
                "added": [str(i) for i in b.get("ids", [])], "removed": [], "recipients": [],
                "names": {}, "hidden": [], "online": None,
            }
            if clean(b.get("picker"), 40):     # a person's own page
                g["picker"] = clean(b["picker"], 40)
            SHARES["galleries"].append(g)
            save()
            return {"id": g["id"]}
        g = find(b["id"])
        if action == "add":
            ids = [str(i) for i in b["ids"]]
            g["removed"] = [i for i in g["removed"] if i not in ids]
            g["added"] = list(dict.fromkeys(g["added"] + ids))
        elif action == "remove":
            ids = set(str(i) for i in b["ids"])
            g["added"] = [i for i in g["added"] if i not in ids]
            g["removed"] = list(dict.fromkeys(g["removed"] + sorted(ids)))
        elif action == "update":
            if "title" in b:
                g["title"] = clean(b["title"]) or g["title"]
            if "note" in b:
                g["note"] = (b["note"] or "").strip()[:2000]
            if "minRating" in b:
                g["minRating"] = max(0, min(app.MAX_RATING, int(b["minRating"])))
            if "recipients" in b:
                g["recipients"] = list(dict.fromkeys(clean(r, 80) for r in b["recipients"] if clean(r, 80)))
            if "names" in b:
                g["names"] = {clean(k, 80): clean(v, 80) for k, v in b["names"].items() if clean(v, 80) and clean(v, 80) != k}
            if "hidden" in b:
                g["hidden"] = [clean(x, 80) for x in b["hidden"]]
            if "picker" in b:     # a gallery made for one person: picks come back under this name, nobody's asked
                g["picker"] = clean(b["picker"] or "", 40)
                if not g["picker"]:
                    del g["picker"]
        elif action == "delete":
            if g.get("online") and JOB["status"] == "running":
                raise ValueError("Wait until the upload finishes")
            SHARES["galleries"] = [x for x in SHARES["galleries"] if x is not g]
            if g.get("online"):     # the link stops working: put the site back up without it
                save()
                start(None, "Taking the gallery down…")
                return {}
        else:
            raise KeyError("unknown share action " + action)
        save()
        return {}


# ---------------------------------------------------------------- Cloudflare: tools, sign-in, link name

def no_cloud_in_tests():
    """A test server never signs in to, uploads to or reads from Cloudflare."""
    if app.TESTING:
        raise RuntimeError("Test mode never talks to Cloudflare")


def wrangler(*args, timeout=600, cwd=None):
    no_cloud_in_tests()
    exe = os.path.join(paths()["tools"], "node_modules", ".bin", "wrangler")
    env = dict(os.environ, WRANGLER_SEND_METRICS="false", WRANGLER_HIDE_BANNER="true", CI="1", NO_COLOR="1",
               PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:" + os.environ.get("PATH", ""))
    return subprocess.run([exe, *args], capture_output=True, text=True, timeout=timeout, cwd=cwd, env=env)


def ensure_tools():
    no_cloud_in_tests()
    d = paths()["tools"]
    if os.path.exists(os.path.join(d, "node_modules", ".bin", "wrangler")):
        return
    npm = shutil.which("npm") or "/opt/homebrew/bin/npm"
    if not os.path.exists(npm):
        raise RuntimeError("Lightbox needs Node.js to put galleries online (brew install node)")
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, "package.json"), "w") as f:
        f.write('{"private": true}')
    env = dict(os.environ, PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
    r = subprocess.run([npm, "install", "wrangler@4.173.1", "--no-fund", "--no-audit"], cwd=d, capture_output=True,
                       text=True, timeout=600, env=env)
    if r.returncode:
        app.log("wrangler install failed", r.stdout[-2000:], r.stderr[-2000:])
        raise RuntimeError("Couldn't install Cloudflare's upload tool")


def token():
    no_cloud_in_tests()
    r = wrangler("auth", "token", "--json", timeout=60)
    try:
        j = json.loads(r.stdout)
        t = j.get("token") or j.get("value") or (j.get("result") or {}).get("token")
        if t:
            return t
    except Exception:
        pass
    try:    # older layout: the sign-in wrangler keeps in its config file
        with open(os.path.expanduser("~/Library/Preferences/.wrangler/config/default.toml")) as f:
            m = re.search(r'^oauth_token\s*=\s*"([^"]+)"', f.read(), re.M)
        return m.group(1) if m else None
    except OSError:
        return None


def cf(method, path, body=None, tok=None):
    no_cloud_in_tests()
    req = urllib.request.Request(API + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": "Bearer " + (tok or token() or ""),
                                          "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as ex:
        try:
            return json.loads(ex.read())
        except Exception:
            return {"success": False, "errors": [{"message": f"Cloudflare said {ex.code}"}]}


def cloud_status(check=True):
    """Where the one-time Cloudflare setup stands: signed in? which account? link name picked?"""
    c = SHARES["cloud"]
    out = {"tools": os.path.exists(os.path.join(paths()["tools"], "node_modules", ".bin", "wrangler")),
           "loggedIn": False, "account": c.get("accountName"), "subdomain": c.get("subdomain"),
           "login": dict(LOGIN)}
    if not check or not out["tools"]:
        return out
    r = wrangler("whoami", "--json", timeout=60)
    try:
        who = json.loads(r.stdout)
    except Exception:
        who = {}
    out["loggedIn"] = bool(who.get("loggedIn"))
    if not out["loggedIn"]:
        return out
    tok = token()
    if not c.get("account"):
        accts = (cf("GET", "/accounts", tok=tok).get("result") or [])
        if accts:
            c["account"], c["accountName"] = accts[0]["id"], accts[0].get("name", "")
            save()
    if c.get("account") and not c.get("subdomain"):
        r = cf("GET", f"/accounts/{c['account']}/workers/subdomain", tok=tok)
        sub = (r.get("result") or {}).get("subdomain")
        if sub:
            c["subdomain"] = sub
            save()
    out.update(account=c.get("accountName"), subdomain=c.get("subdomain"))
    return out


def start_login():
    if LOGIN["status"] == "running":
        return

    def run():
        LOGIN.update(status="running", message="Installing Cloudflare's upload tool…")
        try:
            ensure_tools()
            LOGIN.update(message="Approve Lightbox in the browser tab that just opened…")
            r = wrangler("login", timeout=600)
            if r.returncode:
                app.log("wrangler login failed", r.stdout[-2000:], r.stderr[-2000:])
                raise RuntimeError("Signing in to Cloudflare didn't finish")
            SHARES["cloud"].pop("account", None)
            LOGIN.update(status="done", message="")
        except Exception as ex:
            LOGIN.update(status="error", message=str(ex))
    threading.Thread(target=run, daemon=True).start()


def set_subdomain(name):
    name = name.strip().lower()
    if not re.match(r"^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$", name):
        raise ValueError("Use only letters, numbers and dashes")
    st = cloud_status()
    if not st["loggedIn"]:
        raise ValueError("Sign in to Cloudflare first")
    r = cf("PUT", f"/accounts/{SHARES['cloud']['account']}/workers/subdomain", {"subdomain": name})
    if not r.get("success"):
        msg = "; ".join(e.get("message", "") for e in r.get("errors") or []) or "Cloudflare said no"
        if "taken" in msg.lower() or "unavailable" in msg.lower() or "exists" in msg.lower():
            msg = "That name is taken, try another"
        raise ValueError(msg)
    SHARES["cloud"]["subdomain"] = (r.get("result") or {}).get("subdomain") or name
    save()
    return SHARES["cloud"]["subdomain"]


# ---------------------------------------------------------------- the files friends get

def render_dir():
    d = paths()["renders"]
    os.makedirs(d, exist_ok=True)
    return d


def web_copy(e):
    """The phone-friendly picture: 2048 pixels on the long side, crop and rotation applied."""
    path = os.path.join(render_dir(), app.thumb_key(e) + "-w.jpg")
    if not os.path.exists(path):
        im = app.render(e, WEB)
        tmp = path + ".tmp"
        im.save(tmp, "JPEG", quality=84, optimize=True, progressive=True)
        os.replace(tmp, path)
    return path


def full_copy(e):
    """The full-size file: the original for a plain JPEG or a video (minus Lightbox's private tags and
    stars), otherwise a full-resolution JPEG of what you see (crop, rotation, RAW, HEIC)."""
    key = app.thumb_key(e)
    d = render_dir()
    src = app.abs_of(e["rel"])
    ext = os.path.splitext(e["name"])[1].lower()
    meta = os.path.join(d, key + "-o.json")
    info = app.load_json(meta, None)
    if info and os.path.exists(os.path.join(d, info["file"])):
        return os.path.join(d, info["file"]), info
    if e["kind"] != "image":
        out, name = os.path.join(d, key + "-o" + ext), e["name"]
        if ext in (".mp4", ".mov", ".m4v") and os.path.getsize(src) <= MAX_FILE:
            shutil.copyfile(src, out)
        else:   # phones can't play it, or too big for Cloudflare's free plan: an H.264 copy, 720p at most
            out, name = os.path.join(d, key + "-o.mp4"), os.path.splitext(e["name"])[0] + ".mp4"
            ffmpeg = shutil.which("ffmpeg") or "/opt/homebrew/bin/ffmpeg"
            if os.path.exists(ffmpeg):
                subprocess.run([ffmpeg, "-y", "-loglevel", "error", "-i", src, "-vf", "scale='min(1280,iw)':-2",
                                "-c:v", "libx264", "-crf", "26", "-preset", "medium", "-pix_fmt", "yuv420p",
                                "-c:a", "aac", "-b:a", "128k", "-movflags", "+faststart", out],
                               capture_output=True, timeout=3600)
            else:
                subprocess.run(["avconvert", "--source", src, "--output", out, "--preset", "Preset1280x720", "--replace"],
                               capture_output=True, timeout=3600)
            if not os.path.exists(out) or os.path.getsize(out) > MAX_FILE:
                raise RuntimeError(f"{e['name']} is too long to share")
    elif ext in (".jpg", ".jpeg") and not e["crop"] and not e.get("exp"):   # brightened or cropped: render it
        out, name = os.path.join(d, key + "-o.jpg"), e["name"]
        shutil.copyfile(src, out)
        app.ET.run(["-overwrite_original", "-P", "-m", "-XMP-dc:Subject=", "-XMP-xmp:Rating=",
                    "-IPTC:Keywords=", "-XMP-lr:HierarchicalSubject=", out])
    else:
        out, name = os.path.join(d, key + "-o.jpg"), os.path.splitext(e["name"])[0] + ".jpg"
        w, h = app.oriented(e["w"], e["h"], e["o"])
        im = app.render(e, max(w, h, 1024))
        im.save(out, "JPEG", quality=92)
        app.ET.run(["-overwrite_original", "-P", "-m", "-TagsFromFile", src, "-EXIF:DateTimeOriginal",
                    "-EXIF:CreateDate", "-GPS:all", "-EXIF:Make", "-EXIF:Model", out])
    if os.path.getsize(out) > MAX_FILE:     # a huge JPEG: a lighter full-size copy
        im = app.render(e, max(app.oriented(e["w"], e["h"], e["o"])))
        im.save(out, "JPEG", quality=85)
    crc = 0
    with open(out, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            crc = zlib.crc32(chunk, crc)
    info = {"file": os.path.basename(out), "name": name, "size": os.path.getsize(out), "crc": crc}
    app.save_json(meta, info)
    return out, info


def face_for(person, ids):
    """A square picture of this person's face: a big, sharp one, from this gallery if it has a good one."""
    m = app.face_models()
    if not m:
        return None
    cv2, np = m[0], m[1]
    with app.FACELOCK:
        if not app.FACES:
            app.FACES.update(app.load_json(os.path.join(app.CACHE, "faces.json"), {}))
        with app.LOCK:
            spots = []
            for (i, k), who in app.face_owners().items():
                c, e = app.FACES.get(i), app.INDEX.get(i)
                if who != person or not e or not c or k >= len(c.get("boxes", [])):
                    continue
                w, h = app.oriented(e["w"], e["h"], e["o"])
                scale = min(1.0, 1600 / max(w, h, 1))
                px = max(c["boxes"][k][2] * w, c["boxes"][k][3] * h) * scale     # face size in the picture faces come from
                spots.append((px * (1.3 if i in ids else 1), json.loads(json.dumps(e)), k))
    spots.sort(key=lambda s: -s[0])
    best, best_score = None, 0
    for size, e, k in spots[:14]:
        try:
            p = app.face_crop(e, k)
        except Exception:
            app.log("face crop failed", e["rel"], traceback.format_exc())
            continue
        if not p:
            continue
        img = cv2.imread(p, cv2.IMREAD_GRAYSCALE)
        if img is None:
            continue
        sharp = float(cv2.Laplacian(img, cv2.CV_64F).var())     # blurry faces score low
        score = min(size, 220) * np.log1p(sharp)
        if score > best_score:
            best, best_score = p, score
    return best


def nice_name(tag):
    return " ".join(w[:1].upper() + w[1:] for w in tag.split(" "))


def place_name(t):
    """nyc -> NYC, new york -> New York: short ones are usually initials."""
    return t.upper() if len(t) <= 3 else nice_name(t)


def zip_name(title):
    return re.sub(r'[\\/:*?"<>|]+', "-", title).strip(". ") or "Photos"


def snapshot(g):
    """What a gallery looks like online: frozen when you put it online, so later edits wait for Update."""
    with app.LOCK:
        ms = members(g)
        src = g.get("source") or {}
        if src.get("kind") == "tag" and src.get("key") in app.person_tags():
            # a person's page keeps growing, so the latest photos come first; undated ones stay at the bottom
            ms = [e for e in reversed(ms) if photo_day(e)] + [e for e in ms if not photo_day(e)]
        ids = [e["id"] for e in ms]
    # the day each photo first went online, so friends coming back see what's new
    prev = g.get("online") or {}
    first = (prev.get("at") or "")[:10]
    was = prev.get("added") or {i: first for i in prev.get("ids", [])}
    today = time.strftime("%Y-%m-%d")
    with app.LOCK:
        look = looks(ids)
    return {"ids": ids, "look": look, "title": g["title"], "note": g["note"], "names": dict(g.get("names", {})),
            "hidden": list(g.get("hidden", [])), "picker": g.get("picker", ""), "at": time.strftime("%Y-%m-%d %H:%M:%S"),
            "added": {i: was.get(i) or today for i in ids}}


def link_or_copy(src, dst):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    try:
        os.link(src, dst)
    except OSError:
        shutil.copyfile(src, dst)


def build_gallery(g, snap, pub, progress):
    """Write one gallery's page, list and pictures into the site folder."""
    gdir = os.path.join(pub, "g", g["id"])
    with app.LOCK:
        entries = [json.loads(json.dumps(app.INDEX[i])) for i in snap["ids"] if i in app.INDEX]
        people = set(app.people_names())
        cats = {c["name"]: set(c["tags"]) for c in app.STATE["tagCategories"]}
    filters = {t: "place" for t in cats.get("Places", ())}
    filters.update({t: "scene" for t in cats.get("Scenes", ()) if t not in ("people", "family")})
    photos, used_names, total, cams = [], set(), 0, {}
    for e in entries:
        key = app.thumb_key(e)
        ext = os.path.splitext(e["name"])[1].lower()
        try:
            link_or_copy(app.cached_image(e, "thumb"), os.path.join(gdir, "t", key + ".jpg"))
            if e["kind"] == "image":
                link_or_copy(web_copy(e), os.path.join(gdir, "w", key + ".jpg"))
            full, info = full_copy(e)
        except Exception:
            app.log("share: skipped", e["rel"], traceback.format_exc())
            progress()
            continue
        oext = os.path.splitext(info["file"])[1]
        link_or_copy(full, os.path.join(gdir, "o", key + oext))
        name, n = info["name"], 1
        while name.lower() in used_names:
            n += 1
            stem, x = os.path.splitext(info["name"])
            name = f"{stem} ({n}){x}"
        used_names.add(name.lower())
        w, h = app.oriented(e["w"], e["h"], e["o"])
        if e["crop"]:
            c = app.raw_to_disp(e["crop"], e["o"])
            w, h = round(w * (c[2] - c[0])), round(h * (c[3] - c[1]))
        photos.append({
            "k": key, "o": key + oext, "n": name, "s": info["size"], "crc": info["crc"],
            "w": w or 4, "h": h or 3, "day": photo_day(e), "t": (e.get("date") or "")[11:16],
            "v": e["kind"] != "image", "p": sorted(set(e["tags"]) & people),
            "g": sorted(t for t in e["tags"] if t in filters),
            "a": (snap.get("added") or {}).get(e["id"], snap["at"][:10]),
        })
        total += info["size"]
        if e.get("camera"):
            cams[e["camera"]] = cams.get(e["camera"], 0) + 1
        progress()
    # people: who's in these photos, by the names you chose for this gallery
    hidden = set(snap.get("hidden", []))
    count = {}
    for p in photos:
        p["p"] = [x for x in p["p"] if x not in hidden]
        for x in p["p"]:
            count[x] = count.get(x, 0) + 1
    ids = set(snap["ids"])
    folks = []
    # someone in every photo (Ana in "Ana's Pics") isn't worth a button: tapping it would change nothing
    count = {k: v for k, v in count.items() if v < len(photos) or len(photos) == 1}
    for i, (person, n) in enumerate(sorted(count.items(), key=lambda kv: (-kv[1], kv[0]))):
        face = face_for(person, ids)
        f = None
        if face:
            f = f"f/{i}.jpg"
            link_or_copy(face, os.path.join(gdir, f))
        folks.append({"id": person, "name": snap["names"].get(person) or (SHARES.get("myName") if person == "me" else "") or nice_name(person), "face": f, "n": n})
    lookup = {f["id"]: j for j, f in enumerate(folks)}
    for p in photos:
        p["p"] = [lookup[x] for x in p["p"] if x in lookup]
    # places and scenes friends can filter by: not ones every photo has, places first, most used first
    used = {}
    for p in photos:
        for t in p["g"]:
            used[t] = used.get(t, 0) + 1
    tags = sorted(((t, n) for t, n in used.items() if n < len(photos)),
                  key=lambda tn: (filters[tn[0]] != "place", -tn[1], tn[0]))
    tix = {t: j for j, (t, _) in enumerate(tags)}
    for p in photos:
        p["g"] = [tix[t] for t in p["g"] if t in tix]
    man = {"title": snap["title"], "note": snap["note"], "updated": snap["at"], "photos": photos,
           "tags": [{"name": nice_name(t) if filters[t] == "scene" else place_name(t), "kind": filters[t], "n": n} for t, n in tags],
           "cameras": [c for c, _ in sorted(cams.items(), key=lambda cn: -cn[1])][:2],
           "people": [{k: v for k, v in f.items() if k != "id"} for f in folks],
           "size": total, "zipPart": ZIP_PART, "zipName": zip_name(snap["title"])}
    man["owner"] = SHARES.get("myName") or ""
    if snap.get("picker"):    # a gallery made for one person: their picks come back under this name, no asking
        man["picker"] = snap["picker"]
    os.makedirs(gdir, exist_ok=True)
    with open(os.path.join(gdir, "manifest.json"), "w") as f:
        json.dump(man, f, separators=(",", ":"))
    with open(os.path.join(GALLERY_SRC, "gallery.html")) as f:
        page = f.read()
    cover = photos[0] if photos else None
    esc = lambda s: (s or "").replace("&", "&amp;").replace("<", "&lt;").replace('"', "&quot;")
    days = sorted({p["day"] for p in photos if p["day"]})
    when = ""
    if days:
        when = days[0] if days[0] == days[-1] else f"{days[0]} – {days[-1]}"
    desc = snap["note"] or f"{len(photos)} photo{'' if len(photos) == 1 else 's'}" + (f" · {when}" if when else "")
    page = (page.replace("{{TITLE}}", esc(snap["title"])).replace("{{DESC}}", esc(desc[:300]))
            .replace("{{IMAGE}}", f"{base_url()}/g/{g['id']}/w/{cover['k']}.jpg" if cover and not cover["v"] else "")
            .replace("{{URL}}", f"{base_url()}/g/{g['id']}/").replace("{{V}}", VERSION[0]))
    with open(os.path.join(gdir, "index.html"), "w") as f:
        f.write(page)
    return len(photos)


VERSION = [""]


def build_site(new_snaps, progress):
    site = paths()["site"]
    pub = os.path.join(site, "public")
    shutil.rmtree(pub, ignore_errors=True)
    os.makedirs(os.path.join(pub, "_g"), exist_ok=True)
    stamp = ""
    for name in ("gallery.js", "gallery.css"):
        shutil.copyfile(os.path.join(GALLERY_SRC, name), os.path.join(pub, "_g", name))
        stamp += str(os.path.getmtime(os.path.join(GALLERY_SRC, name)))
    VERSION[0] = format(zlib.crc32(stamp.encode()), "x")
    for name in ("_headers", "robots.txt", "index.html"):
        shutil.copyfile(os.path.join(GALLERY_SRC, "site-" + name), os.path.join(pub, name))
    shutil.copyfile(os.path.join(GALLERY_SRC, "worker.js"), os.path.join(site, "worker.js"))
    conf = {
        "name": WORKER, "main": "worker.js", "compatibility_date": "2025-09-01",
        "account_id": SHARES["cloud"]["account"], "workers_dev": True, "preview_urls": False,
        "assets": {"directory": "./public", "binding": "ASSETS", "not_found_handling": "none",
                   "html_handling": "auto-trailing-slash"},
    }
    if SHARES["cloud"].get("kv"):
        conf["kv_namespaces"] = [{"binding": "PICKS", "id": SHARES["cloud"]["kv"]}]
    with open(os.path.join(site, "wrangler.jsonc"), "w") as f:
        json.dump(conf, f, indent=2)
    with SLOCK:
        todo = []
        for g in SHARES["galleries"]:
            snap = new_snaps.get(g["id"]) or g.get("online")
            if snap:
                todo.append((g, snap))
    counted = sum(len(s["ids"]) for _, s in todo)
    JOB.update(total=counted, done=0)
    for g, snap in todo:
        build_gallery(g, snap, pub, progress)
    n = sum(len(fs) for _, _, fs in os.walk(pub))
    if n > MAX_FILES:
        raise RuntimeError(f"That's more photos online than Cloudflare's free plan allows ({n:,} files). "
                           "Take an old gallery down first.")
    return site


def deploy(site):
    no_cloud_in_tests()
    exe = os.path.join(paths()["tools"], "node_modules", ".bin", "wrangler")
    env = dict(os.environ, WRANGLER_SEND_METRICS="false", WRANGLER_HIDE_BANNER="true", CI="1", NO_COLOR="1",
               PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
    p = subprocess.Popen([exe, "deploy", "--config", os.path.join(site, "wrangler.jsonc")], cwd=site, env=env,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines = []
    for line in p.stdout:
        lines.append(line)
        m = re.search(r"Uploaded (\d+) of (\d+) assets", line)
        if m:
            # Cloudflare counts files (each photo is a small, a phone-sized and a full-size file), so show a share
            pct = int(m.group(1)) * 100 // max(1, int(m.group(2)))
            JOB.update(message=f"Uploading… {pct}%", done=0, total=0)
    p.wait(timeout=60)
    lines = [re.sub(r"\x1b\[[0-9;]*m", "", ln) for ln in lines]
    out = "".join(lines)
    if p.returncode:
        app.log("wrangler deploy failed", out[-4000:])
        if "code: 10034" in out or "verify your email" in out:
            raise RuntimeError("Cloudflare wants you to confirm your email address first. Open the email from "
                               "Cloudflare (or resend it from dash.cloudflare.com, under your profile), click the "
                               "link, then try again here.")
        if "workers.dev subdomain" in out:
            SHARES["cloud"].pop("subdomain", None)
            raise NeedSetup("subdomain")
        if "Not logged in" in out or "Authentication error" in out or "auth" in out.lower() and "10000" in out:
            raise NeedSetup("login")
        # the reason is on the line after "[ERROR] A request to the Cloudflare API … failed."
        why = ""
        for i, ln in enumerate(lines):
            if "[ERROR]" in ln:
                why = ln.split("[ERROR]", 1)[1].strip()
                nxt = lines[i + 1].strip() if i + 1 < len(lines) else ""
                if "request to the Cloudflare API" in why and nxt:
                    why = nxt
        why = re.sub(r"\s*\[code: \d+\]", "", why)
        raise RuntimeError("Cloudflare didn't take the upload" + (": " + why[:300] if why else ""))


# ---------------------------------------------------------------- what friends picked

KV_TITLE = "lightbox-share-picks"
PICKS = {}      # gallery id -> (time fetched, picks)


def ensure_kv():
    """Free Cloudflare storage where the gallery page keeps each friend's picks."""
    c = SHARES["cloud"]
    if c.get("kv"):
        return c["kv"]
    base = f"/accounts/{c['account']}/storage/kv/namespaces"
    r = cf("GET", base + "?per_page=100")
    ns = next((n for n in r.get("result") or [] if n.get("title") == KV_TITLE), None)
    if not ns:
        r = cf("POST", base, {"title": KV_TITLE})
        if not r.get("success"):
            raise RuntimeError("; ".join(e.get("message", "") for e in r.get("errors") or []))
        ns = r["result"]
    c["kv"] = ns["id"]
    save()
    return c["kv"]


def picks(gid, fresh=False):
    """[{name, ids, at}] for one gallery: who circled which photos."""
    got = PICKS.get(gid)
    if got and not fresh and time.time() - got[0] < 60:
        return got[1]
    c = SHARES["cloud"]
    g = find(gid)
    if not c.get("kv") or not g.get("online"):
        return []
    tok = token()
    base = f"/accounts/{c['account']}/storage/kv/namespaces/{c['kv']}"
    keys = [k["name"] for k in cf("GET", f"{base}/keys?prefix={gid}/&limit=1000", tok=tok).get("result") or []]
    with app.LOCK:
        by_key = {app.thumb_key(app.INDEX[i]): i for i in g["online"]["ids"] if i in app.INDEX}
    out = []
    for k in keys:
        req = urllib.request.Request(f"{API}{base}/values/{urllib.parse.quote(k, safe='')}",
                                     headers={"Authorization": "Bearer " + (tok or "")})
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                v = json.loads(r.read())
        except Exception:
            continue
        ids = [by_key[x] for x in v.get("keys", []) if x in by_key]
        if ids:
            out.append({"name": clean(v.get("name"), 40) or "Someone", "ids": ids, "at": v.get("at")})
    out.sort(key=lambda x: -len(x["ids"]))
    PICKS[gid] = (time.time(), out)
    return out


class NeedSetup(Exception):
    pass


def start(gid, message="Putting the gallery online…", many=None):
    if JOB["status"] == "running":
        raise ValueError("Already putting a gallery online, one moment")
    JOB.update(status="running", id=gid, many=many, message=message, done=0, total=0, url=None, need=None)
    threading.Thread(target=publish_job, args=(gid, many), daemon=True).start()


def publish_job(gid, many=None):
    try:
        JOB.update(message="Checking Cloudflare…")
        ensure_tools()
        st = cloud_status()
        if not st["loggedIn"]:
            raise NeedSetup("login")
        if not st["subdomain"]:
            raise NeedSetup("subdomain")
        try:
            ensure_kv()
        except Exception:     # the gallery still works without picks coming back
            app.log("share: no storage for picks", traceback.format_exc())
        snaps = {}
        for one in ([gid] if gid else []) + list(many or []):
            with SLOCK:
                g = find(one)
                snap = snapshot(g)
            if snap["ids"]:
                snaps[one] = snap
            elif gid:
                raise ValueError("The gallery has no photos")
        JOB.update(message="Preparing photos…")

        def tick():
            JOB["done"] += 1
        site = build_site(snaps, tick)
        JOB.update(message="Uploading…", done=0, total=0)
        deploy(site)
        url = None
        with SLOCK:
            for one, snap in snaps.items():
                g = find(one)
                g["online"] = snap
                if one == gid:
                    url = link(g)
            if snaps:
                save()
        JOB.update(status="done", message="Online", url=url)
        app.log("share: published", gid[:4] + "…")      # never the whole link: logs get shared
    except NeedSetup as ex:
        JOB.update(status="error", need=str(ex), message="Cloudflare isn't set up yet")
    except Exception as ex:
        app.log("share failed", traceback.format_exc())
        JOB.update(status="error", message=str(ex))
    app.GEN[0] += 1


def take_down(gid):
    with SLOCK:
        g = find(gid)
        if not g.get("online"):
            return
        if JOB["status"] == "running":
            raise ValueError("Wait until the upload finishes")
        prev = g["online"]
        g["online"] = None
        save()
    try:
        start(None, "Taking the gallery down…")
    except Exception:
        g["online"] = prev
        save()
        raise


def route(action, b):
    if action == "job":
        return dict(JOB)
    if action == "cloud":
        return cloud_status()
    if action == "login":
        start_login()
        return {}
    if action == "subdomain":
        return {"subdomain": set_subdomain(b.get("name", ""))}
    if action == "publish":
        start(b["id"])
        return {}
    if action == "picks":
        return {"picks": picks(b["id"], bool(b.get("fresh")))}
    if action == "publish_all":
        with SLOCK:
            ids = [g["id"] for g in SHARES["galleries"] if g.get("online") and g["id"] in set(b.get("ids") or [])]
        if not ids:
            raise ValueError("Nothing to update")
        start(None, f"Updating {len(ids)} links…", many=ids)
        return {}
    if action == "sync":
        start(None, "Updating…")
        return {}
    if action == "takedown":
        take_down(b["id"])
        return {}
    if action == "copy":
        url = link(find(b["id"]))
        if url:
            subprocess.run(["pbcopy"], input=url.encode(), timeout=10)
        return {"url": url}
    if action == "preview" and app.TESTING:    # tests: build the site for `wrangler dev`, as if it were online
        SHARES["cloud"].setdefault("account", "local")
        SHARES["cloud"].setdefault("subdomain", "local")
        with SLOCK:
            g = find(b["id"])
            snap = snapshot(g)
        build_site({g["id"]: snap}, lambda: None)
        g["online"] = snap
        save()
        app.GEN[0] += 1
        return {"site": paths()["site"]}
    if action == "reveal":
        subprocess.Popen(["open", paths()["site"]])
        return {}
    r = op(action, b)
    app.GEN[0] += 1
    return r
