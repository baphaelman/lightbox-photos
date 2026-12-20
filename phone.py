"""Lightbox Phone: private offline-capable iPhone web app + automatic two-way sync.

Deploys a dedicated Cloudflare Worker (`lightbox-phone`) with its own 20,000-file asset
budget and its own KV namespace (`lightbox-phone-sync`), reusing the Cloudflare login and
wrangler CLI already managed by share.py.

Two-way flow:
  Phone -> Mac:
    - Offline edits (stars, "Hard as shit", reject, tags, places, albums, rotate, crop,
      trash, new albums/tags) are saved locally on the phone and pushed to KV (`ops/`).
    - Photos imported from a camera stick plugged into the iPhone stay queued in the
      phone's IndexedDB until uploaded on Wi-Fi into KV (`upload/<uid>`).
    - Whenever this Mac is awake and online, Lightbox pulls pending uploads + ops from KV,
      imports new photos into ~/Desktop/pics/<Month YYYY>/, applies every edit through
      server.py (with full Undo + XMP/Finder mirror), and immediately deletes them from KV.
  Mac -> Phone:
    - Rebuilds library.json + hardlinks thumbnails/previews and runs an incremental
      `wrangler deploy` so only changed/new files upload.
"""
import calendar
import hashlib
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

from PIL import Image, ImageDraw

app = None      # server module, set by server.py
share = None    # share module, set by server.py

WORKER = "lightbox-phone"
KV_TITLE = "lightbox-phone-sync"
MAX_FILES = 19500
PHONE_SRC = os.path.join(os.path.dirname(os.path.abspath(__file__)), "phone")

CFG = {}
PLOCK = threading.RLock()
JOB = {"status": "idle", "phase": "", "message": "", "done": 0, "total": 0, "at": None}
_SYNC_LOCK = threading.RLock()
# One namespace scan per 3 minutes leaves over half the free quota for phone and manual use.
PULL_INTERVAL = 180
_next_pull = 0
_list_reset = 0
_LAST_CHANGE_SEEN = [0.0, None]   # [timestamp, fingerprint] for debouncing auto-push


def paths():
    base = os.path.join(app.CACHE, "phone")
    return {
        "file": os.path.join(app.SUPPORT, "phone.json"),
        "site": os.path.join(base, "site"),
        "incoming": os.path.join(base, "incoming"),
        "icons": os.path.join(base, "icons"),
    }


def load():
    with PLOCK:
        CFG.clear()
        CFG.update(app.load_json(paths()["file"], {}))
        CFG.setdefault("enabled", False)
        CFG.setdefault("autoSync", True)
        CFG.setdefault("kv", "")
        CFG.setdefault("lastSync", "")
        CFG.setdefault("lastPull", "")
        CFG.setdefault("lastFinger", "")
        if not CFG.get("token"):
            # a new phone link (first run, or the old one was deleted from phone.json to revoke it): the next sync
            # must redeploy, which takes the old link's pages and worker down
            CFG["token"] = secrets.token_urlsafe(24)
            CFG["lastFinger"] = ""
        CFG.setdefault("appliedOps", [])
        CFG.setdefault("uidMap", {})
        CFG.setdefault("deferredOps", [])
        CFG.setdefault("recentPull", None)
        CFG.setdefault("online", False)
        CFG.setdefault("photoCount", 0)


def save():
    with PLOCK:
        # Keep appliedOps bounded so phone.json stays tiny
        if len(CFG.get("appliedOps", [])) > 5000:
            CFG["appliedOps"] = CFG["appliedOps"][-5000:]
        app.save_json(paths()["file"], CFG)


def url():
    sub = share.SHARES.get("cloud", {}).get("subdomain")
    if not sub or not CFG.get("token"):
        return None
    return f"https://{WORKER}.{sub}.workers.dev/p/{CFG['token']}/"


def client_state():
    with PLOCK:
        return {
            "enabled": bool(CFG.get("enabled")),
            "online": bool(CFG.get("online")),
            "autoSync": bool(CFG.get("autoSync", True)),
            "url": url() if CFG.get("enabled") else None,
            "lastSync": CFG.get("lastSync") or "",
            "lastPull": CFG.get("lastPull") or "",
            "photoCount": CFG.get("photoCount", 0),
            "recentPull": CFG.get("recentPull"),
            "job": dict(JOB),
        }


# ---------------------------------------------------------------- KV helpers

def ensure_kv():
    c = share.SHARES["cloud"]
    if CFG.get("kv"):
        return CFG["kv"]
    base = f"/accounts/{c['account']}/storage/kv/namespaces"
    r = share.cf("GET", base + "?per_page=100")
    ns = next((n for n in r.get("result") or [] if n.get("title") == KV_TITLE), None)
    if not ns:
        r = share.cf("POST", base, {"title": KV_TITLE})
        if not r.get("success"):
            raise RuntimeError("; ".join(e.get("message", "") for e in r.get("errors") or []) or "Couldn't create KV")
        ns = r["result"]
    CFG["kv"] = ns["id"]
    save()
    return CFG["kv"]


_TOK_CACHE = [0.0, None]   # [expires_ts, token]


def get_token(fresh=False):
    """Fast token lookup: reads wrangler's config directly unless near expiry, avoiding Node spawns."""
    now = time.time()
    if not fresh and _TOK_CACHE[1] and now < _TOK_CACHE[0] - 120:
        return _TOK_CACHE[1]
    if not fresh:
        try:
            with open(os.path.expanduser("~/Library/Preferences/.wrangler/config/default.toml")) as f:
                txt = f.read()
            m_tok = re.search(r'^oauth_token\s*=\s*"([^"]+)"', txt, re.M)
            m_exp = re.search(r'^expiration_time\s*=\s*"([^"]+)"', txt, re.M)
            if m_tok and m_exp:
                # ISO timestamp like 2026-12-15T03:12:00.000Z
                ts_str = re.sub(r"\.\d+Z$", "Z", m_exp.group(1))
                exp = calendar.timegm(time.strptime(ts_str, "%Y-%m-%dT%H:%M:%SZ"))
                if now < exp - 120:
                    _TOK_CACHE[0], _TOK_CACHE[1] = exp, m_tok.group(1)
                    return _TOK_CACHE[1]
        except Exception:
            pass
    tok = share.token()
    if tok:
        _TOK_CACHE[0], _TOK_CACHE[1] = now + 600, tok
    return tok


def fake_kv():
    """Tests only: a folder standing in for Cloudflare's storage, so phone sync can be tried offline."""
    return os.environ.get("LIGHTBOX_FAKE_KV") if app.TESTING else None


def _fake_list(prefix):
    root, out = fake_kv(), []
    for dirpath, _, files in os.walk(root):
        for f in files:
            if f.endswith(".meta.json"):
                continue
            name = os.path.relpath(os.path.join(dirpath, f), root).replace(os.sep, "/")
            if name.startswith(prefix):
                meta = app.load_json(os.path.join(dirpath, f + ".meta.json"), {})
                out.append({"name": name, "metadata": meta})
    return sorted(out, key=lambda k: k["name"])


def _quota_message():
    reset = time.strftime("%I:%M %p", time.localtime(_list_reset)).lstrip("0")
    return f"Phone sync paused until {reset} (Cloudflare daily limit)."


def kv_list(prefix, tok):
    global _list_reset
    if time.time() < _list_reset:
        raise RuntimeError(_quota_message())
    if fake_kv():
        return _fake_list(prefix)
    acct = share.SHARES["cloud"].get("account")
    kv_id = CFG.get("kv")
    if not acct or not kv_id:
        return []
    out, cursor = [], None
    base = f"/accounts/{acct}/storage/kv/namespaces/{kv_id}/keys"
    for _ in range(20):
        q = "?limit=1000"
        if prefix:
            q += "&prefix=" + urllib.parse.quote(prefix, safe="")
        if cursor:
            q += f"&cursor={urllib.parse.quote(cursor, safe='')}"
        r = share.cf("GET", base + q, tok=tok)
        if not r.get("success"):
            if any(e.get("code") in (10000, 9109) for e in r.get("errors") or []):
                tok = get_token(fresh=True)
                r = share.cf("GET", base + q, tok=tok)
            if not r.get("success"):
                errors = r.get("errors") or []
                if any(e.get("code") == 10048 for e in errors):
                    _list_reset = (int(time.time()) // 86400 + 1) * 86400
                    raise RuntimeError(_quota_message())
                raise RuntimeError("Could not check phone changes. Will retry automatically.")
        out.extend(r.get("result") or [])
        info = r.get("result_info") or {}
        cursor = info.get("cursor")
        if not cursor:
            break
    return out


def kv_get_bytes(key, tok):
    if fake_kv():
        with open(os.path.join(fake_kv(), key), "rb") as f:
            return f.read()
    share.no_cloud_in_tests()
    acct = share.SHARES["cloud"].get("account")
    kv_id = CFG.get("kv")
    url_ = f"{share.API}/accounts/{acct}/storage/kv/namespaces/{kv_id}/values/{urllib.parse.quote(key, safe='')}"
    req = urllib.request.Request(url_, headers={"Authorization": "Bearer " + (tok or "")})
    with urllib.request.urlopen(req, timeout=120) as r:
        return r.read()


def kv_delete(key, tok):
    if fake_kv():
        for p in (os.path.join(fake_kv(), key), os.path.join(fake_kv(), key + ".meta.json")):
            if os.path.exists(p):
                os.remove(p)
        return
    acct = share.SHARES["cloud"].get("account")
    kv_id = CFG.get("kv")
    share.cf("DELETE", f"/accounts/{acct}/storage/kv/namespaces/{kv_id}/values/{urllib.parse.quote(key, safe='')}", tok=tok)


# ---------------------------------------------------------------- Pull (Phone -> Mac)

def _safe_filename(name):
    name = os.path.basename(str(name or "IMG.JPG")).replace("/", "_").replace("\\", "_")
    name = re.sub(r"[\x00-\x1f\x7f]", "_", name).strip(". ")     # no line breaks or other control characters
    if not name or name.startswith("."):
        name = "IMG.JPG"
    return name[:160]


# What a photo or video file starts with. Anything else sent from the phone is dropped unread: only someone with
# the phone link can send files, but exiftool shouldn't be handed whatever arrives.
def _looks_like_media(raw, name):
    ext = os.path.splitext(name)[1].lower()
    if ext not in app.IMAGE_EXT | app.VIDEO_EXT:
        return False
    head = bytes(raw[:16])
    return (head.startswith(b"\xff\xd8\xff")                         # JPEG
            or head.startswith(b"\x89PNG\r\n\x1a\n")
            or head[4:8] == b"ftyp"                                    # HEIC, MOV, MP4
            or head[:4] in (b"II*\x00", b"MM\x00*", b"IIU\x00")        # TIFF, DNG, ARW, RW2
            or head[:6] in (b"GIF87a", b"GIF89a")
            or (head[:4] == b"RIFF" and head[8:12] in (b"WEBP", b"AVI "))
            or head[:4] in (b"\x00\x00\x01\xba", b"\x00\x00\x01\xb3")    # MPEG
            or head[4:8] in (b"moov", b"mdat", b"wide", b"free"))          # older QuickTime


def _apply_one_op(op, pid):
    """Apply a single phone edit to the Mac library via server.py's real operations."""
    kind = op.get("op")
    if kind == "createAlbum":
        name = str(op.get("name") or "").strip()
        if not name:
            return False
        with app.LOCK:
            exists = any(a.lower() == name.lower() for a in app.STATE["albums"])
        if not exists:
            try:
                app.op_album("create", {"name": name, "parent": op.get("parent") or ""})
                return True
            except ValueError:
                return False
        return False

    if kind == "createTag":
        name = str(op.get("name") or "").strip()
        if not name:
            return False
        with app.LOCK:
            exists = any(t.lower() == name.lower() for t in app.STATE["knownTags"])
        if not exists:
            try:
                app.op_tag("create", {"name": name, "category": op.get("category") or ""})
                return True
            except ValueError:
                return False
        return False

    if not pid:
        return False
    with app.LOCK:
        if pid not in app.INDEX:
            return False

    if kind == "rate":
        app.op_meta([pid], "rate", {"value": int(op.get("value", 0))})
        return True
    if kind == "addTag":
        app.op_meta([pid], "addTag", {"tag": str(op.get("tag") or "")})
        return True
    if kind == "removeTag":
        app.op_meta([pid], "removeTag", {"tag": str(op.get("tag") or "")})
        return True
    if kind == "setPlace":
        app.op_meta([pid], "setPlace", {"place": str(op.get("place") or "")})
        return True
    if kind == "addAlbum":
        app.op_meta([pid], "addAlbum", {"album": str(op.get("album") or "")})
        return True
    if kind == "removeAlbum":
        app.op_meta([pid], "removeAlbum", {"album": str(op.get("album") or "")})
        return True
    if kind == "rotate":
        d = 1 if int(op.get("dir", 1)) >= 0 else -1
        app.op_meta([pid], "rotate", {"dir": d})
        return True
    if kind == "crop":
        app.op_meta([pid], "crop", {"crop": op.get("crop")})
        return True
    if kind == "trash":
        app.op_trash([pid])
        return True
    return False


def _import_uploaded_photo(uid, meta, raw_bytes):
    """Save one stick photo uploaded from the phone into ~/Desktop/pics/<Month YYYY>/."""
    inc = paths()["incoming"]
    os.makedirs(inc, exist_ok=True)
    name = _safe_filename(meta.get("name"))
    tmp = os.path.join(inc, f"{uid}-{name}")
    with open(tmp, "wb") as f:
        f.write(raw_bytes)
    lm = meta.get("lastModified")
    if lm and float(lm) > 1e9:
        ts = float(lm) / 1000.0 if float(lm) > 1e11 else float(lm)
        try:
            os.utime(tmp, (ts, ts))
        except OSError:
            pass

    try:
        exif = app.exif_read([tmp]).get(tmp, {})
        date = app.parse_date(exif.get("DateTimeOriginal")) or app.parse_date(exif.get("CreateDate"))
        if not date and meta.get("date"):
            date = app.parse_date(meta.get("date"))
        key = app.photo_key(name, date)
        with app.LOCK:
            for e in app.INDEX.values():
                if app.photo_key(e["name"], e["date"]) == key:
                    return e["id"], False   # already in library

        if date:
            y, mo = int(date[:4]), int(date[5:7])
        else:
            t = time.localtime(os.stat(tmp).st_mtime)
            y, mo = t.tm_year, t.tm_mon
        dest = app.month_folder(y, mo)
        os.makedirs(dest, exist_ok=True)
        dst = app.unique_path(dest, name)
        with app.FSLOCK:
            shutil.move(tmp, dst)
        rel = app.rel_of(dst)
        app.scan()
        with app.LOCK:
            entry = next((e for e in app.INDEX.values() if e["rel"] == rel), None)
        return (entry["id"], True) if entry else (None, False)
    finally:
        if os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass


def pull(tok=None, delete_ops=True):
    """Pull queued stick uploads and offline edits from Cloudflare KV into this Mac.
    Returns (applied_ops_count, imported_uploads_count, processed_op_keys).
    """
    if fake_kv():
        tok = "fake"
    elif not CFG.get("kv") or not share.SHARES.get("cloud", {}).get("account"):
        return 0, 0, []
    tok = tok or get_token()
    if not tok:
        raise RuntimeError("Sign in to Cloudflare to sync your phone.")

    imported_ids = []
    imported_count = 0
    keys = kv_list("", tok)
    up_keys = [k for k in keys if k["name"].startswith("upload/")]
    for k in up_keys:
        uid = k["name"][len("upload/"):]
        if not uid:
            continue
        if uid in CFG["uidMap"]:
            kv_delete(k["name"], tok)
            continue
        meta = k.get("metadata") or {}
        try:
            if os.path.splitext(_safe_filename(meta.get("name")))[1].lower() not in app.IMAGE_EXT | app.VIDEO_EXT:
                app.log("phone: dropped an upload that isn't a photo or video", uid, repr(meta.get("name")))
                kv_delete(k["name"], tok)
                continue
            raw = kv_get_bytes(k["name"], tok)
            if not _looks_like_media(raw, _safe_filename(meta.get("name"))):
                app.log("phone: dropped an upload that doesn't look like a photo or video", uid, repr(meta.get("name")))
                kv_delete(k["name"], tok)
                continue
            pid, is_new = _import_uploaded_photo(uid, meta, raw)
            if pid:
                with PLOCK:
                    CFG["uidMap"][uid] = pid
                    save()
                if is_new:
                    imported_ids.append(pid)
                    imported_count += 1
                kv_delete(k["name"], tok)
                app.log("phone: imported upload", uid, meta.get("name"), "->", pid)
        except Exception:
            app.log("phone: upload pull failed", uid, traceback.format_exc())

    # Apply currentLocation to freshly imported stick photos (unless an incoming op sets their place)
    op_keys = [k for k in keys if k["name"].startswith("ops/")]
    op_keys.sort(key=lambda k: k["name"])
    incoming_ops = []
    for k in op_keys:
        try:
            raw = kv_get_bytes(k["name"], tok)
            batch = json.loads(raw)
            if isinstance(batch, dict) and isinstance(batch.get("ops"), list):
                incoming_ops.extend(batch["ops"])
        except Exception:
            app.log("phone: bad ops batch", k["name"], traceback.format_exc())

    # Combine previously deferred ops (for stick photos that hadn't uploaded yet) + newly fetched ops
    with PLOCK:
        applied_set = set(CFG.get("appliedOps", []))
        combined = list(CFG.get("deferredOps", [])) + incoming_ops
    seen_ids = set()
    ordered_ops = []
    for op in combined:
        oid = op.get("id")
        if not oid or oid in applied_set or oid in seen_ids:
            continue
        seen_ids.add(oid)
        ordered_ops.append(op)
    ordered_ops.sort(key=lambda o: (o.get("at") or 0))

    if imported_ids:
        with app.LOCK:
            place = app.STATE.get("currentLocation", "")
            app.STATE["lastImport"] = imported_ids + [i for i in app.STATE.get("lastImport", []) if i not in imported_ids]
            app.STATE["lastImport"] = app.STATE["lastImport"][:500]
            if place:
                app.apply_location(place, imported_ids, replace=False)
            app.save_state()

    applied_count = 0
    still_deferred = []
    for op in ordered_ops:
        kind = op.get("op")
        raw_pid = op.get("photoId")
        if kind in ("createAlbum", "createTag"):
            try:
                if _apply_one_op(op, None):
                    applied_count += 1
                applied_set.add(op["id"])
                CFG["appliedOps"].append(op["id"])
            except Exception:
                app.log("phone: op failed", op, traceback.format_exc())
            continue

        if raw_pid and str(raw_pid).startswith("u_"):
            mapped = CFG["uidMap"].get(raw_pid)
            if not mapped:
                # Photo from stick hasn't uploaded from phone yet — hold the edit until it lands!
                still_deferred.append(op)
                continue
            pid = mapped
        else:
            pid = raw_pid

        try:
            if _apply_one_op(op, pid):
                applied_count += 1
            applied_set.add(op["id"])
            CFG["appliedOps"].append(op["id"])
        except Exception:
            app.log("phone: op failed", op, traceback.format_exc())

    with PLOCK:
        CFG["deferredOps"] = still_deferred[-2000:]
        CFG["lastPull"] = time.strftime("%Y-%m-%d %H:%M:%S")
        if applied_count or imported_count:
            CFG["recentPull"] = {
                "ops": applied_count,
                "uploads": imported_count,
                "at": CFG["lastPull"],
            }
        save()

    # Optionally delete processed op batches now, or let sync_now delete them right after deploy succeeds
    # so the phone never sees a gap between KV clearing and the updated library.json going live.
    op_key_names = [k["name"] for k in op_keys]
    if delete_ops:
        for kn in op_key_names:
            try:
                kv_delete(kn, tok)
            except Exception:
                pass

    if applied_count or imported_count:
        app.GEN[0] += 1
        app.log(f"phone: pulled {applied_count} edits, {imported_count} uploads")
    return applied_count, imported_count, op_key_names


# ---------------------------------------------------------------- Push (Mac -> Phone)

def _source_stamp():
    parts = []
    for name in ("index.html", "phone.css", "phone.js", "sw.js", "manifest.webmanifest", "worker.js"):
        p = os.path.join(PHONE_SRC, name)
        if os.path.exists(p):
            parts.append(f"{name}:{int(os.path.getmtime(p))}")
    return format(zlib.crc32("|".join(parts).encode()), "x")


def fingerprint():
    """Fast hash of everything the phone displays, so we skip deploys when nothing changed."""
    h = hashlib.md5()
    h.update(_source_stamp().encode())
    with app.LOCK:
        for e in sorted(app.INDEX.values(), key=lambda x: x["id"]):
            h.update(f"{e['id']}|{app.thumb_key(e)}|{e['rating']}|{e['tags']}|{e['albums']}|{e['crop']}|{e['date']}|{e['rel']}\n".encode())
        meta = {
            "albums": app.STATE["albums"],
            "albumParent": app.STATE["albumParent"],
            "knownTags": app.STATE["knownTags"],
            "tagGroups": app.STATE["tagGroups"],
            "tagCategories": app.STATE["tagCategories"],
            "currentLocation": app.STATE.get("currentLocation", ""),
            "uidMap": sorted(CFG.get("uidMap", {}).keys()),
        }
        h.update(json.dumps(meta, sort_keys=True).encode())
    return h.hexdigest()


def ensure_icons():
    """Generate crisp iPhone Home Screen icons matching Lightbox's orange camera emblem."""
    d = paths()["icons"]
    os.makedirs(d, exist_ok=True)
    out = {}
    for name, size in (("apple-touch-icon.png", 180), ("icon-192.png", 192), ("icon-512.png", 512)):
        p = os.path.join(d, name)
        out[name] = p
        if os.path.exists(p):
            continue
        # Draw at 2x then downsample with Lanczos for crisp anti-aliased edges
        s = size * 2
        im = Image.new("RGBA", (s, s), (22, 22, 25, 255))
        dr = ImageDraw.Draw(im)
        # Camera body (orange #e8a33d)
        bx0, by0, bx1, by1 = int(s * 0.14), int(s * 0.25), int(s * 0.86), int(s * 0.78)
        dr.rounded_rectangle([bx0, by0, bx1, by1], radius=int(s * 0.10), fill=(232, 163, 61, 255))
        # Viewfinder bump
        vx0, vy0, vx1, vy1 = int(s * 0.34), int(s * 0.18), int(s * 0.56), int(s * 0.28)
        dr.rounded_rectangle([vx0, vy0, vx1, vy1], radius=int(s * 0.04), fill=(232, 163, 61, 255))
        # Lens outer dark ring
        cx, cy = s // 2, int(s * 0.515)
        r1 = int(s * 0.18)
        dr.ellipse([cx - r1, cy - r1, cx + r1, cy + r1], fill=(24, 24, 27, 255))
        # Lens inner subtle gleam
        r2 = int(s * 0.095)
        dr.ellipse([cx - r2, cy - r2, cx + r2, cy + r2], fill=(42, 42, 48, 255))
        r3 = int(s * 0.03)
        dr.ellipse([cx - int(s * 0.05) - r3, cy - int(s * 0.05) - r3, cx - int(s * 0.05) + r3, cy - int(s * 0.05) + r3],
                   fill=(232, 163, 61, 180))
        im = im.resize((size, size), Image.LANCZOS).convert("RGB")
        im.save(p, "PNG", optimize=True)
    return out


def build_site(progress):
    site = paths()["site"]
    pub = os.path.join(site, "public")
    shutil.rmtree(pub, ignore_errors=True)
    tok = CFG["token"]
    pdir = os.path.join(pub, "p", tok)
    os.makedirs(pdir, exist_ok=True)

    for name in ("_headers", "robots.txt", "index.html"):
        shutil.copyfile(os.path.join(PHONE_SRC, "site-" + name), os.path.join(pub, name))
    shutil.copyfile(os.path.join(PHONE_SRC, "worker.js"), os.path.join(site, "worker.js"))

    ver = _source_stamp()
    for name in ("index.html", "phone.css", "phone.js", "sw.js", "manifest.webmanifest"):
        with open(os.path.join(PHONE_SRC, name), "r", encoding="utf-8") as f:
            txt = f.read()
        txt = txt.replace("{{TOKEN}}", tok).replace("{{V}}", ver)
        with open(os.path.join(pdir, name), "w", encoding="utf-8") as f:
            f.write(txt)

    for name, src in ensure_icons().items():
        share.link_or_copy(src, os.path.join(pdir, name))

    with app.LOCK:
        ordered = sorted(app.INDEX.values(), key=lambda e: app.path_sort_key(e["rel"]))
        entries = [json.loads(json.dumps(e)) for e in ordered]
        seen = set(app.SEEN)
        albums = sorted(app.STATE["albums"], key=str.lower)
        album_parent = dict(app.STATE["albumParent"])
        known_tags = list(app.STATE["knownTags"])
        tag_groups = json.loads(json.dumps(app.STATE["tagGroups"]))
        tag_categories = json.loads(json.dumps(app.STATE["tagCategories"]))
        people = sorted(app.people_names())
        places = sorted(app.place_tags())
        current_loc = app.STATE.get("currentLocation", "")
        uid_map = dict(CFG.get("uidMap", {}))

    JOB.update(total=len(entries), done=0)
    photos = []
    for e in entries:
        key = app.thumb_key(e)
        ext = os.path.splitext(e["name"])[1].lower()
        has_uncropped = False
        video_file = None
        try:
            share.link_or_copy(app.cached_image(e, "thumb"), os.path.join(pdir, "t", key + ".jpg"))
            if e["kind"] == "image":
                share.link_or_copy(app.cached_image(e, "preview"), os.path.join(pdir, "w", key + ".jpg"))
                if e["crop"]:
                    share.link_or_copy(app.cached_image(e, "full"), os.path.join(pdir, "u", key + ".jpg"))
                    has_uncropped = True
            else:
                full, info = share.full_copy(e)
                vext = os.path.splitext(info["file"])[1]
                video_file = key + vext
                share.link_or_copy(full, os.path.join(pdir, "v", video_file))
        except Exception:
            app.log("phone: skipped", e["rel"], traceback.format_exc())
            progress()
            continue

        fw, fh = app.oriented(e["w"], e["h"], e["o"])
        dc = app.raw_to_disp(e["crop"], e["o"]) if e["crop"] else None
        w, h = fw, fh
        if dc:
            w, h = round(fw * (dc[2] - dc[0])), round(fh * (dc[3] - dc[1]))

        photos.append({
            "id": e["id"],
            "tk": key,
            "name": e["name"],
            "folder": e["folder"],
            "month": app.month_of(e["rel"]) or "",
            "kind": e["kind"],
            "v": video_file,
            "date": e.get("date") or "",
            "day": share.photo_day(e),
            "camera": e.get("camera") or "",
            "rating": e["rating"],
            "tags": e["tags"],
            "albums": e["albums"],
            "crop": dc,
            "u": has_uncropped,
            "w": w or 4,
            "h": h or 3,
            "fw": fw or 4,
            "fh": fh or 3,
            "seen": e["id"] in seen or e["rating"] != 0,
            "canRotate": ext in app.ORIENT_WRITABLE,
            "canCrop": ext in app.XMP_WRITABLE and ext in app.PILLOW_OK,
        })
        progress()

    lib = {
        "rev": ver + "-" + str(int(time.time())),
        "syncedAt": time.strftime("%Y-%m-%d %H:%M:%S"),
        "photos": photos,
        "albums": albums,
        "albumParent": album_parent,
        "knownTags": known_tags,
        "tagGroups": tag_groups,
        "tagCategories": tag_categories,
        "people": people,
        "places": places,
        "currentLocation": current_loc,
        "topRating": app.TOP_RATING,
        "importedUids": uid_map,
    }
    with open(os.path.join(pdir, "library.json"), "w", encoding="utf-8") as f:
        json.dump(lib, f, separators=(",", ":"))

    conf = {
        "name": WORKER,
        "main": "worker.js",
        "compatibility_date": "2025-09-01",
        "account_id": share.SHARES["cloud"]["account"],
        "workers_dev": True,
        "preview_urls": False,
        "vars": {"TOKEN": tok},
        "assets": {
            "directory": "./public",
            "binding": "ASSETS",
            "not_found_handling": "none",
            "html_handling": "auto-trailing-slash",
        },
        "kv_namespaces": [{"binding": "SYNC", "id": CFG["kv"]}],
    }
    with open(os.path.join(site, "wrangler.jsonc"), "w", encoding="utf-8") as f:
        json.dump(conf, f, indent=2)

    n = sum(len(fs) for _, _, fs in os.walk(pub))
    if n > MAX_FILES:
        raise RuntimeError(f"Library has {n:,} files, over Cloudflare's 20,000-file free limit")
    return site, len(photos)


def deploy(site):
    share.no_cloud_in_tests()
    exe = os.path.join(share.paths()["tools"], "node_modules", ".bin", "wrangler")
    env = dict(os.environ, WRANGLER_SEND_METRICS="false", WRANGLER_HIDE_BANNER="true", CI="1", NO_COLOR="1",
               PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")
    p = subprocess.Popen([exe, "deploy", "--config", os.path.join(site, "wrangler.jsonc")], cwd=site, env=env,
                         stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
    lines = []
    for line in p.stdout:
        lines.append(line)
        m = re.search(r"Uploaded (\d+) of (\d+) assets", line)
        if m:
            pct = int(m.group(1)) * 100 // max(1, int(m.group(2)))
            JOB.update(message=f"Uploading to phone… {pct}%", done=0, total=0)
    p.wait(timeout=60)
    lines = [re.sub(r"\x1b\[[0-9;]*m", "", ln) for ln in lines]
    out = "".join(lines)
    if p.returncode:
        app.log("phone wrangler deploy failed", out[-4000:])
        raise RuntimeError("Cloudflare upload didn't finish — check lightbox.log")


def sync_now(force=False, background=False, pulled=None):
    if background:
        if JOB["status"] == "running":
            return {"running": True}
        threading.Thread(target=sync_now, kwargs={"force": force, "background": False}, daemon=True).start()
        return {"started": True}

    if not _SYNC_LOCK.acquire(blocking=False):
        return {"running": True}
    try:
        JOB.update(status="running", phase="check", message="Checking Cloudflare…", done=0, total=0)
        share.ensure_tools()
        st = share.cloud_status()
        if not st["loggedIn"]:
            raise RuntimeError("Sign in to Cloudflare first (via Shared galleries)")
        if not st["subdomain"]:
            raise RuntimeError("Pick your Cloudflare link name first (via Shared galleries)")
        ensure_kv()
        tok = get_token()

        JOB.update(phase="pull", message="Pulling phone changes…")
        ops_n, up_n, op_key_names = pulled if pulled is not None else pull(tok=tok, delete_ops=False)

        fp = fingerprint()
        if not force and CFG.get("online") and fp == CFG.get("lastFinger") and not ops_n and not up_n:
            for kn in op_key_names:
                try:
                    kv_delete(kn, tok)
                except Exception:
                    pass
            JOB.update(status="done", phase="idle", message="Up to date", at=time.strftime("%H:%M:%S"))
            return {"ops": 0, "uploads": 0, "pushed": False, "url": url()}

        JOB.update(phase="build", message="Preparing photos for phone…")

        def tick():
            JOB["done"] += 1

        site, count = build_site(tick)
        JOB.update(phase="upload", message="Syncing to phone…", done=0, total=0)
        deploy(site)

        # Now that updated library.json is live, clear processed op batches from KV
        for kn in op_key_names:
            try:
                kv_delete(kn, tok)
            except Exception:
                pass

        with PLOCK:
            CFG["enabled"] = True
            CFG["online"] = True
            CFG["lastSync"] = time.strftime("%Y-%m-%d %H:%M:%S")
            CFG["lastFinger"] = fp
            CFG["photoCount"] = count
            save()

        JOB.update(status="done", phase="idle", message="Synced", done=0, total=0, at=time.strftime("%H:%M:%S"))
        app.GEN[0] += 1
        app.log(f"phone: synced {count} photos ({ops_n} edits, {up_n} uploads pulled)")
        return {"ops": ops_n, "uploads": up_n, "pushed": True, "count": count, "url": url()}
    except Exception as ex:
        app.log("phone sync failed", traceback.format_exc())
        JOB.update(status="error", message=str(ex))
        app.GEN[0] += 1
        return {"error": str(ex)}
    finally:
        _SYNC_LOCK.release()


def _auto_sync():
    """Called under the sync lock. Keep quick Mac pushes independent of inbox checks."""
    global _next_pull
    now = time.time()
    if now < _list_reset:
        return
    pulled = (0, 0, [])
    if CFG.get("kv") and now >= _next_pull:
        _next_pull = now + PULL_INTERVAL
        try:
            pulled = pull(delete_ops=False)
        except Exception as ex:
            app.log("phone: background pull error", traceback.format_exc())
            JOB.update(status="error", phase="pull", message=str(ex))
            app.GEN[0] += 1
            return
        if JOB["status"] == "error" and JOB["phase"] == "pull":
            JOB.update(status="idle", phase="", message="")
            app.GEN[0] += 1

    ops_n, up_n, op_key_names = pulled
    fp = fingerprint()
    if fp != _LAST_CHANGE_SEEN[1]:
        _LAST_CHANGE_SEEN[:] = [now, fp]
    dirty = fp != CFG.get("lastFinger") or not CFG.get("online")
    settled = now - _LAST_CHANGE_SEEN[0] >= 15 and not app.PENDING and not app.WRITING
    if ops_n or up_n or (dirty and settled):
        sync_now(force=bool(ops_n or up_n), pulled=pulled)
    elif op_key_names and not dirty:
        tok = get_token()
        for kn in op_key_names:
            try:
                kv_delete(kn, tok)
            except Exception:
                pass


def sync_loop():
    time.sleep(8)
    while True:
        try:
            if CFG.get("enabled") and CFG.get("autoSync") and share.SHARES.get("cloud", {}).get("account"):
                if _SYNC_LOCK.acquire(blocking=False):
                    try:
                        _auto_sync()
                    finally:
                        _SYNC_LOCK.release()
        except Exception:
            app.log("phone: sync_loop error", traceback.format_exc())
        time.sleep(45)


def qr_svg():
    u = url()
    if not u:
        return None
    try:
        import io
        import segno
        buf = io.BytesIO()
        segno.make(u, error="m").save(buf, kind="svg", scale=6, border=2, dark="#141416", light="#ffffff")
        return buf.getvalue()
    except Exception:
        return None


def route(action, b):
    if action == "status":
        return client_state()
    if action == "enable":
        with PLOCK:
            CFG["enabled"] = True
            save()
        sync_now(force=True, background=True)
        app.GEN[0] += 1
        return client_state()
    if action == "sync":
        sync_now(force=bool(b.get("force")), background=True)
        return client_state()
    if action == "settings":
        with PLOCK:
            if "autoSync" in b:
                CFG["autoSync"] = bool(b["autoSync"])
            if "enabled" in b:
                CFG["enabled"] = bool(b["enabled"])
            save()
        app.GEN[0] += 1
        return client_state()
    if action == "copy":
        u = url()
        if u:
            subprocess.run(["pbcopy"], input=u.encode(), timeout=10)
        return {"url": u}
    raise KeyError("unknown phone action " + action)
