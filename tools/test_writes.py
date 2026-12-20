#!/usr/bin/env python3
"""Checks that Lightbox writes photo files correctly, on copies, never on the real library.

    python3 tools/test_writes.py

Copies a few real photos (landscape, portrait, turned by the camera, HEIC, video) into a temporary
folder, starts a separate test Lightbox on them, makes every kind of edit (stars, reject, tags, places,
albums, rotate, crop, brighten, undo, trash, and the edits the phone sends), and checks after each one:

- what is written in the file (XMP stars, keywords, crop, brightening; EXIF orientation),
- the Finder tags and colour dot,
- that the picture itself is untouched (same pixels, same compressed image data, same file),
- that a fresh start reading only the files gets everything back.

It also checks that test mode refuses to start when any of its folders is shared with the real Lightbox.
Prints each failure (VERBOSE=1 prints every check) and ends with OK or the list of failures.
Exit code 0 means everything passed.
"""
import hashlib
import json
import os
import plistlib
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.request

from PIL import Image

APP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PICS = os.path.expanduser("~/Desktop/pics")
EXIFTOOL = shutil.which("exiftool") or "/opt/homebrew/bin/exiftool"
PY = "/usr/bin/python3" if os.path.exists("/usr/bin/python3") else sys.executable

# Which of your photos to copy in, by role, as paths inside pics/ (e.g. {"landscape": "2025/may/IMG_0001.JPG"}).
# They live outside the code, in test-photos.json in Lightbox's Application Support folder, so the code names
# nobody's photos. Without that file, or if one is gone, the first photo of the right kind is used.
CHOSEN = {}
try:
    with open(os.path.expanduser("~/Library/Application Support/Lightbox/test-photos.json")) as f:
        CHOSEN = json.load(f)
except (OSError, ValueError):
    pass
WANT = {
    "landscape": (CHOSEN.get("landscape", ""), lambda x: x.get("Orientation") in (1, None) and x["w"] > x["h"], ".jpg"),
    "portrait": (CHOSEN.get("portrait", ""), lambda x: x.get("Orientation") in (1, None) and x["h"] > x["w"], ".jpg"),
    "turned": (CHOSEN.get("turned", ""), lambda x: x.get("Orientation") in (6, 8), ".jpg"),
    "heic": (CHOSEN.get("heic", ""), lambda x: True, ".heic"),
    "video": (CHOSEN.get("video", ""), lambda x: True, ".mpg"),
}
UPLOAD = (CHOSEN.get("upload", ""), ".jpg")     # plays a photo sent from the phone's camera stick

FAILS = []
PASSES = [0]


def check(ok, what):
    if ok:
        PASSES[0] += 1
        if os.environ.get("VERBOSE"):
            print("  ok   " + what)
    else:
        FAILS.append(what)
        print("  FAIL " + what)
    return ok


# ---------------------------------------------------------------- reading files

def exif(paths):
    out = subprocess.run([EXIFTOOL, "-j", "-n", "-m", "-XMP-xmp:Rating", "-XMP-dc:Subject", "-IFD0:Orientation",
                          "-XMP-crs:HasCrop", "-XMP-crs:CropTop", "-XMP-crs:CropLeft", "-XMP-crs:CropBottom",
                          "-XMP-crs:CropRight", "-XMP-crs:Exposure2012", "-ImageWidth", "-ImageHeight", *paths],
                         capture_output=True, text=True).stdout
    res = {}
    for d in json.loads(out or "[]"):
        s = d.get("Subject")
        d["Subject"] = [] if s is None else [str(x) for x in (s if isinstance(s, list) else [s])]
        d["w"], d["h"] = d.get("ImageWidth") or 0, d.get("ImageHeight") or 0
        res[os.path.realpath(d["SourceFile"])] = d
    return res


def xattr(path, name):
    r = subprocess.run(["/usr/bin/xattr", "-px", name, path], capture_output=True, text=True)
    return bytes.fromhex("".join(r.stdout.split())) if r.returncode == 0 else None


def finder_tags(path):
    raw = xattr(path, "com.apple.metadata:_kMDItemUserTags")
    return [str(t) for t in plistlib.loads(raw)] if raw else []


def finder_colour(path):
    info = xattr(path, "com.apple.FinderInfo")
    return (info[9] >> 1) & 7 if info and len(info) == 32 else 0


def picture_fingerprint(path, ext):
    """What must never change: for JPEGs the decoded pixels and the compressed image data; else the whole file."""
    with open(path, "rb") as f:
        data = f.read()
    if ext != ".jpg":
        return hashlib.md5(data).hexdigest()
    with Image.open(path) as im:
        pixels = hashlib.md5(im.tobytes()).hexdigest()
    return pixels + "/" + hashlib.md5(data[image_data_start(data):]).hexdigest()


def image_data_start(data):
    """Where the JPEG's compressed picture starts: walk the header segments (the embedded thumbnail has
    its own start-of-scan marker inside the EXIF segment, so a plain search would land there)."""
    i = 2
    while i + 4 <= len(data):
        if data[i] != 0xFF:
            raise ValueError("not a JPEG segment")
        marker = data[i + 1]
        if marker == 0xDA:
            return i
        i += 2 + int.from_bytes(data[i + 2:i + 4], "big")
    raise ValueError("no picture data")


# ---------------------------------------------------------------- the test server

class Lightbox:
    def __init__(self, root):
        self.root = root
        self.port = free_port()
        self.env = dict(os.environ,
                        LIGHTBOX_DESKTOP=os.path.join(root, "Desktop"),
                        LIGHTBOX_SUPPORT=os.path.join(root, "Support"),
                        LIGHTBOX_CACHE=os.path.join(root, "Cache"),
                        LIGHTBOX_TRASH_DIR=os.path.join(root, "Trash"),
                        LIGHTBOX_FAKE_KV=os.path.join(root, "FakeKV"),
                        LIGHTBOX_PORT=str(self.port),
                        PATH="/opt/homebrew/bin:/usr/bin:/bin")
        for k in ("LIGHTBOX_SUPPORT", "LIGHTBOX_CACHE", "LIGHTBOX_FAKE_KV"):
            os.makedirs(self.env[k], exist_ok=True)
        self.p = None

    def start(self):
        self.out = open(os.path.join(self.root, "server-output.txt"), "ab")
        self.p = subprocess.Popen([PY, os.path.join(APP, "server.py")], cwd=APP, env=self.env,
                                  stdin=subprocess.DEVNULL, stdout=self.out, stderr=subprocess.STDOUT)
        for _ in range(240):
            if self.p.poll() is not None:
                raise RuntimeError("the test server stopped:\n" + open(self.out.name).read()[-3000:])
            try:
                self.state()
                return
            except OSError:
                time.sleep(0.25)
        raise RuntimeError("the test server didn't start")

    def stop(self):
        if self.p and self.p.poll() is None:
            self.p.terminate()
            try:
                self.p.wait(10)
            except subprocess.TimeoutExpired:
                self.p.kill()
        self.p = None

    def call(self, path, body=None):
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}",
                                     data=None if body is None else json.dumps(body).encode(),
                                     headers={"X-Lightbox": "1", "Content-Type": "application/json"},
                                     method="GET" if body is None else "POST")
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.loads(r.read())
        except urllib.error.HTTPError as ex:
            raise RuntimeError(f"{path} said {ex.code}: {ex.read()[:500]!r}")

    def state(self):
        return self.call("/api/state?gen=-1")

    def settle(self):
        """Wait until every edit is written to the files."""
        time.sleep(0.4)
        for _ in range(200):
            if self.call("/api/state?gen=-1")["pending"] == 0:
                return
            time.sleep(0.15)
        raise RuntimeError("edits never finished writing")

    def meta(self, ids, op, **extra):
        r = self.call("/api/meta", {"ids": ids, "op": op, **extra})
        self.settle()
        return r


def free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


# ---------------------------------------------------------------- what each photo should say

STAR_COLOR = {1: 7, 2: 6, 3: 3, 4: 2}
TOP = "Hard as shit"


class Expect:
    """What we believe each photo carries; compared against the files after every step."""

    def __init__(self, lb, photos):
        self.lb = lb
        self.photos = photos        # role -> {"id", "path", "ext", "fp", "ino"}
        self.want = {r: {"rating": 0, "tags": [], "albums": [], "o": p["o"], "crop": None, "exp": 0}
                     for r, p in photos.items()}

    def verify(self, step, roles=None):
        roles = roles or list(self.photos)
        files = exif([self.photos[r]["path"] for r in roles])
        for r in roles:
            p, w = self.photos[r], self.want[r]
            path, ext = p["path"], p["ext"]
            x = files.get(os.path.realpath(path), {})
            name = f"{step}: {r}"
            xmp = ext == ".jpg"
            if xmp:
                rating = x.get("Rating")
                check((rating or 0) == w["rating"], f"{name} stars in the file are {w['rating']} (found {rating})")
                subj = sorted(x["Subject"])
                check(subj == sorted(w["tags"] + ["album: " + a for a in w["albums"]]),
                      f"{name} keywords in the file are {sorted(w['tags'])} + albums {sorted(w['albums'])} (found {subj})")
                check((x.get("Orientation") or 1) == w["o"], f"{name} orientation is {w['o']} (found {x.get('Orientation')})")
                if w["crop"] == "kept":
                    check(x.get("HasCrop") in (1, True, "True"), f"{name} crop still in the file")
                elif w["crop"]:
                    got = [x.get(k) for k in ("CropTop", "CropLeft", "CropBottom", "CropRight")]
                    check(x.get("HasCrop") in (1, True, "True") and all(abs((g or -9) - e) < 1e-4 for g, e in zip(got, w["crop"])),
                          f"{name} crop in the file is {w['crop']} (found {got})")
                else:
                    check(not x.get("HasCrop") and x.get("CropTop") is None, f"{name} no crop left in the file")
                exp = x.get("Exposure2012")
                check(abs(float(exp or 0) - w["exp"]) < 1e-6 and (w["exp"] != 0 or exp is None),
                      f"{name} brightening in the file is {w['exp']} (found {exp})")
            mirror = []
            if w["rating"] == 4:
                mirror.append(TOP)
            elif w["rating"] > 0:
                mirror.append("★" * w["rating"])
            elif w["rating"] < 0:
                mirror.append("rejected")
            mirror += w["tags"] + ["album: " + a for a in w["albums"]]
            got = [t.split("\n")[0] for t in finder_tags(path)]
            check(sorted(got) == sorted(mirror), f"{name} Finder tags are {mirror} (found {got})")
            colour = STAR_COLOR.get(w["rating"], 1 if w["rating"] < 0 else 0)
            check(finder_colour(path) == colour, f"{name} Finder colour dot is {colour} (found {finder_colour(path)})")
            check(picture_fingerprint(path, ext) == p["fp"], f"{name} picture itself untouched")
            check(os.stat(path).st_ino == p["ino"], f"{name} still the same file (written in place)")


# ---------------------------------------------------------------- the checks

def refuses_shared_folders(tmp):
    print("\nTest mode refuses to share anything with the real Lightbox")
    real_support = os.path.expanduser("~/Library/Application Support/Lightbox")
    good = {"LIGHTBOX_DESKTOP": os.path.join(tmp, "Desktop"), "LIGHTBOX_SUPPORT": os.path.join(tmp, "S"),
            "LIGHTBOX_CACHE": os.path.join(tmp, "C"), "LIGHTBOX_TRASH_DIR": os.path.join(tmp, "T"),
            "LIGHTBOX_PORT": str(free_port())}
    cases = {
        "only the photos folder set": {"LIGHTBOX_DESKTOP": good["LIGHTBOX_DESKTOP"], "LIGHTBOX_PORT": good["LIGHTBOX_PORT"]},
        "no separate cache": {k: v for k, v in good.items() if k != "LIGHTBOX_CACHE"},
        "no separate trash": {k: v for k, v in good.items() if k != "LIGHTBOX_TRASH_DIR"},
        "the real Application Support": {**good, "LIGHTBOX_SUPPORT": real_support},
        "a folder inside the real Application Support": {**good, "LIGHTBOX_SUPPORT": os.path.join(real_support, "x")},
        "the real Desktop": {**good, "LIGHTBOX_DESKTOP": os.path.expanduser("~/Desktop")},
        "the real port": {**good, "LIGHTBOX_PORT": "4747"},
        "only the port set": {"LIGHTBOX_PORT": good["LIGHTBOX_PORT"]},
    }
    base = {k: v for k, v in os.environ.items() if not k.startswith("LIGHTBOX_")}
    # Importing runs the check without ever starting a server, so a broken check can't touch anything.
    for what, env in cases.items():
        r = subprocess.run([PY, "-c", "import server"], cwd=APP, env={**base, **env}, capture_output=True, text=True, timeout=60)
        check(r.returncode == 2 and "refused" in r.stderr, f"refuses {what}")
    r = subprocess.run([PY, "-c", "import server; print(server.TESTING, server.SUPPORT)"], cwd=APP,
                       env={**base, **good}, capture_output=True, text=True, timeout=60)
    check(r.returncode == 0 and r.stdout.startswith("True " + good["LIGHTBOX_SUPPORT"]), "accepts fully separate folders")


def pick_photos(tmp):
    """Copy one photo per role into the test library (2026/december)."""
    dest = os.path.join(tmp, "Desktop", "pics", "2026", "december")
    os.makedirs(dest)
    info = exif([os.path.join(PICS, rel) for rel, _, _ in WANT.values()])
    chosen = {}
    for role, (rel, ok, ext) in WANT.items():
        src = os.path.join(PICS, rel)
        if not (os.path.exists(src) and ok(info.get(os.path.realpath(src), {"w": 0, "h": 0}))):
            src = find_like(ok, ext)
        if not src:
            print(f"  (no {role} photo in the library, skipped)")
            continue
        dst = os.path.join(dest, f"{role}{os.path.splitext(src)[1]}")
        shutil.copyfile(src, dst)       # the picture only: no Finder tags, no other file attributes
        chosen[role] = dst
    # a dark picture, so automatic brightening has something to do
    dark = Image.linear_gradient("L").resize((1200, 800)).point(lambda v: v // 8).convert("RGB")
    chosen["dark"] = os.path.join(dest, "dark.jpg")
    dark.save(chosen["dark"], quality=90)
    return chosen


def find_like(ok, ext):
    for d, _, files in os.walk(PICS):
        for f in sorted(files):
            if f.lower().endswith(ext):
                p = os.path.join(d, f)
                if ok(exif([p]).get(os.path.realpath(p), {"w": 0, "h": 0})):
                    return p
    return None


def clean_start(chosen):
    """Wipe what the copies carried in from the real library, so every check starts from nothing."""
    for path in chosen.values():
        if path.lower().endswith(".jpg"):
            subprocess.run([EXIFTOOL, "-overwrite_original_in_place", "-q", "-m", "-XMP-xmp:Rating=", "-XMP-dc:Subject=",
                            "-XMP-crs:all=", path], check=True)


def main():
    tmp = tempfile.mkdtemp(prefix="lightbox-write-test-")
    lb = None
    try:
        refuses_shared_folders(tmp)

        print("\nSetting up a test library")
        chosen = pick_photos(tmp)
        clean_start(chosen)
        lb = Lightbox(tmp)
        lb.start()
        st = lb.state()
        check(st.get("testing") is True, "the server says it is in test mode")
        by_rel = {p["rel"]: p for p in st["photos"]}
        photos = {}
        files = exif(list(chosen.values()))
        for role, path in chosen.items():
            rel = os.path.relpath(path, os.path.join(tmp, "Desktop", "pics"))
            p = by_rel.get(rel)
            if not check(p is not None, f"{role} is in the test library"):
                continue
            ext = os.path.splitext(path)[1].lower()
            photos[role] = {"id": p["id"], "path": path, "ext": ext, "fp": picture_fingerprint(path, ext),
                            "ino": os.stat(path).st_ino, "o": files.get(os.path.realpath(path), {}).get("Orientation") or 1}
        ex = Expect(lb, photos)
        ids = {r: p["id"] for r, p in photos.items()}
        every = list(ids.values())
        jpgs = [r for r in photos if photos[r]["ext"] == ".jpg"]

        print("\nStars, reject, Hard as shit")
        for v in (1, 2, 3, 4, 0):
            lb.meta(every, "rate", value=v)
            for r in photos:
                ex.want[r]["rating"] = v
            ex.verify(f"rate {v}")
        lb.meta(every, "reject")
        for r in photos:
            ex.want[r]["rating"] = -1
        ex.verify("reject")
        lb.meta(every, "reject")       # pressing X again takes the reject back
        for r in photos:
            ex.want[r]["rating"] = 0
        ex.verify("un-reject")
        lb.meta([ids["landscape"]], "rate", value=2)
        ex.want["landscape"]["rating"] = 2

        print("\nTags and places")
        lb.meta(every, "addTag", tag="test tag one")
        lb.meta(every, "addTag", tag="test tag two")
        for r in photos:
            ex.want[r]["tags"] = ["test tag one", "test tag two"]
        ex.verify("add two tags")
        lb.meta(every, "removeTag", tag="test tag one")
        for r in photos:
            ex.want[r]["tags"] = ["test tag two"]
        ex.verify("remove a tag")
        lb.meta(every, "setPlace", place="Testville")
        for r in photos:
            ex.want[r]["tags"] = ["test tag two", "Testville"]
        ex.verify("set a place")
        lb.meta(every, "setPlace", place="Otherplace")
        for r in photos:
            ex.want[r]["tags"] = ["test tag two", "Otherplace"]
        ex.verify("a new place replaces the old one")
        lb.meta(every, "setPlace", place="")
        for r in photos:
            ex.want[r]["tags"] = ["test tag two"]
        ex.verify("clear the place")

        print("\nAlbums")
        lb.meta(every, "addAlbum", album="Test album")
        for r in photos:
            ex.want[r]["albums"] = ["Test album"]
        ex.verify("add to an album")
        lb.call("/api/album/create", {"name": "Inner album", "parent": "Test album"})
        lb.meta([ids["landscape"]], "addAlbum", album="Inner album")
        ex.want["landscape"]["albums"] = ["Test album", "Inner album"]
        ex.verify("add to an album inside it", ["landscape"])
        lb.meta([ids["landscape"]], "removeAlbum", album="Test album")
        ex.want["landscape"]["albums"] = []
        ex.verify("out of an album means out of the albums inside it", ["landscape"])

        print("\nRotate (only the orientation tag changes)")
        cw = {1: 6, 6: 3, 3: 8, 8: 1}
        lb.meta(every, "rotate", dir=1)
        for r in jpgs:
            ex.want[r]["o"] = cw[ex.want[r]["o"]]
        ex.verify("rotate right")
        lb.meta(every, "rotate", dir=-1)
        for r in jpgs:
            ex.want[r]["o"] = photos[r]["o"]
        ex.verify("rotate left again")

        print("\nCrop")
        disp = [0.1, 0.2, 0.8, 0.9]      # left, top, right, bottom as you see the photo
        lb.meta([ids["landscape"]], "crop", crop=disp)
        ex.want["landscape"]["crop"] = [0.2, 0.1, 0.9, 0.8]       # the file stores top, left, bottom, right
        ex.verify("crop", ["landscape"])
        if "turned" in photos:
            lb.meta([ids["turned"]], "crop", crop=disp)
            got = next(p for p in lb.state()["photos"] if p["id"] == ids["turned"])["crop"]
            check(got and all(abs(a - b) < 1e-4 for a, b in zip(got, disp)), f"crop on a photo the camera turned reads back as drawn (found {got})")
            ex.want["turned"]["crop"] = "kept"
        lb.meta([ids["landscape"]], "crop", crop=None)
        ex.want["landscape"]["crop"] = None
        ex.verify("remove the crop", ["landscape"])
        lb.meta([ids["landscape"]], "crop", crop=disp)
        ex.want["landscape"]["crop"] = [0.2, 0.1, 0.9, 0.8]

        print("\nBrighten")
        lb.meta(every, "brighten", value=0.67)
        for r in jpgs:
            ex.want[r]["exp"] = 0.67
        ex.verify("brighten", jpgs)
        lb.meta(every, "brighten", value=0)
        for r in jpgs:
            ex.want[r]["exp"] = 0
        ex.verify("brightening off", jpgs)
        lb.meta([ids["dark"]], "brighten", value="auto")
        ex.want["dark"]["exp"] = next(p for p in lb.state()["photos"] if p["id"] == ids["dark"])["exp"]
        check(ex.want["dark"]["exp"] > 0, f"automatic brightening lifts a dark photo ({ex.want['dark']['exp']} stops)")
        ex.verify("automatic brightening", ["dark"])

        print("\nUndo (on the test library only)")
        lb.meta([ids["portrait"]], "rate", value=3)
        lb.meta([ids["portrait"]], "rotate", dir=1)
        lb.call("/api/undo", {})
        lb.settle()
        ex.want["portrait"]["rating"] = 3
        ex.verify("undo the rotate", ["portrait"])
        lb.call("/api/undo", {})
        lb.settle()
        ex.want["portrait"]["rating"] = 0
        ex.verify("undo the stars", ["portrait"])

        roles_left = [r for r in photos if ex.want[r]["crop"] != "kept"]
        print("\nA fresh start reads everything back from the files alone")
        before = {p["id"]: p for p in lb.state()["photos"]}
        lb.stop()
        shutil.rmtree(lb.env["LIGHTBOX_CACHE"])
        os.makedirs(lb.env["LIGHTBOX_CACHE"])
        lb.start()
        after = {p["id"]: p for p in lb.state()["photos"]}
        for r, p in photos.items():
            b, a = before.get(p["id"]), after.get(p["id"])
            same = a and b and all(a[k] == b[k] if k not in ("tags", "albums") else sorted(a[k]) == sorted(b[k])
                                   for k in ("rating", "tags", "albums", "crop", "exp", "w", "h"))
            check(bool(same), f"{r}: stars, tags, albums, crop, brightening and size come back after a fresh start"
                              + ("" if same else f" (before {b and {k: b[k] for k in ('rating', 'tags', 'albums', 'crop', 'exp')}}, "
                                                 f"after {a and {k: a[k] for k in ('rating', 'tags', 'albums', 'crop', 'exp')}})"))
        ex.verify("after a fresh start", roles_left)

        print("\nEdits sent from the phone")
        kv = lb.env["LIGHTBOX_FAKE_KV"]

        def phone_ops(batch, ops):
            os.makedirs(os.path.join(kv, "ops"), exist_ok=True)
            with open(os.path.join(kv, "ops", batch), "w") as f:
                json.dump({"batchId": batch, "ops": ops}, f)
            r = lb.call("/api/test/phone-pull", {})
            lb.settle()
            return r

        n = [0]

        def op(kind, pid, **kw):
            n[0] += 1
            return {"id": f"op_test_{n[0]}", "at": 1700000000000 + n[0], "op": kind, "photoId": pid, **kw}

        L = ids["landscape"]
        r = phone_ops("00000000000001-a", [
            op("createAlbum", None, name="Phone album"), op("createTag", None, name="phone tag", category=""),
            op("rate", L, value=4), op("addTag", L, tag="phone tag"), op("removeTag", L, tag="test tag two"),
            op("setPlace", L, place="Phoneplace"), op("addAlbum", L, album="Phone album"), op("rotate", L, dir=1),
            op("crop", L, crop=[0.05, 0.05, 0.95, 0.95]),
        ])
        check(r.get("ops") == 9, f"all 9 phone edits applied (applied {r.get('ops')})")
        w = ex.want["landscape"]
        w.update(rating=4, tags=["phone tag", "Phoneplace"], albums=["Phone album"], o=cw[w["o"]])
        crop = next(p for p in lb.state()["photos"] if p["id"] == L)["crop"]
        check(crop and all(abs(a - b) < 1e-4 for a, b in zip(crop, [0.05, 0.05, 0.95, 0.95])), f"phone crop reads back as drawn (found {crop})")
        w["crop"] = None
        files = exif([photos["landscape"]["path"]])[os.path.realpath(photos["landscape"]["path"])]
        check(files.get("Rating") == 4 and sorted(files["Subject"]) == ["Phoneplace", "album: Phone album", "phone tag"]
              and files.get("Orientation") == w["o"] and files.get("HasCrop") in (1, True, "True"),
              f"phone edits are in the file (found stars {files.get('Rating')}, keywords {files['Subject']}, orientation {files.get('Orientation')})")
        check(sorted(t.split('\n')[0] for t in finder_tags(photos["landscape"]["path"])) == sorted([TOP, "phone tag", "Phoneplace", "album: Phone album"]),
              "phone edits are in the Finder tags")
        check(picture_fingerprint(photos["landscape"]["path"], ".jpg") == photos["landscape"]["fp"], "phone edits left the picture untouched")
        r = phone_ops("00000000000001-a", [op("rate", L, value=1)])
        check(not os.listdir(os.path.join(kv, "ops")), "phone edits are cleared from the inbox once applied")
        again = phone_ops("00000000000002-b", [dict(op("rate", L, value=2), id="op_test_3")])
        check(again.get("ops") == 0, "the same phone edit sent twice is applied once")

        print("\nA photo imported on the phone, with edits made before it reached the Mac")
        src = os.path.join(PICS, UPLOAD[0]) if UPLOAD[0] else ""
        if not os.path.isfile(src):
            src = find_like(lambda x: True, UPLOAD[1]) or ""
        if os.path.isfile(src):
            os.makedirs(os.path.join(kv, "upload"), exist_ok=True)
            held = phone_ops("00000000000003-c", [op("rate", "u_test1", value=3), op("addTag", "u_test1", tag="from the stick")])
            check(held.get("ops") == 0, "edits to a photo still on its way wait instead of failing")
            shutil.copyfile(src, os.path.join(kv, "upload", "u_test1"))
            with open(os.path.join(kv, "upload", "u_test1.meta.json"), "w") as f:
                json.dump({"uid": "u_test1", "name": os.path.basename(src), "size": os.path.getsize(src)}, f)
            got = lb.call("/api/test/phone-pull", {})
            lb.settle()
            check(got.get("uploads") == 1 and got.get("ops") == 2, f"the photo arrives and its 2 waiting edits apply (got {got})")
            new = [p for p in lb.state()["photos"] if p["name"] == os.path.basename(src)]
            if check(len(new) == 1, "the phone's photo is in the library once"):
                path = os.path.join(tmp, "Desktop", "pics", new[0]["rel"])
                x = exif([path])[os.path.realpath(path)]
                check(x.get("Rating") == 3 and "from the stick" in x["Subject"], f"its edits are in the file (found {x.get('Rating')}, {x['Subject']})")
                check(picture_fingerprint(path, ".jpg") == picture_fingerprint(src, ".jpg"), "its picture arrived untouched")

            print("\nFiles from the phone that aren't what they claim")
            # a line break in a name would let it add options of its own to exiftool
            shutil.copyfile(src, os.path.join(kv, "upload", "u_test2"))
            with open(os.path.join(kv, "upload", "u_test2.meta.json"), "w") as f:
                json.dump({"uid": "u_test2", "name": "odd\n-if\n1.jpg", "size": os.path.getsize(src)}, f)
            # not a photo at all, whatever its name says
            with open(os.path.join(kv, "upload", "u_test3"), "wb") as f:
                f.write(b"#!/bin/sh\necho not a photo\n")
            with open(os.path.join(kv, "upload", "u_test3.meta.json"), "w") as f:
                json.dump({"uid": "u_test3", "name": "fake.jpg", "size": 30}, f)
            got = lb.call("/api/test/phone-pull", {})
            lb.settle()
            names = [p["name"] for p in lb.state()["photos"]]
            check("odd_-if_1.jpg" in names and not any("\n" in n for n in names),
                  f"a name with line breaks arrives with them taken out (got {[n for n in names if 'odd' in n]})")
            check("fake.jpg" not in names, "a file that isn't a picture is dropped")
            check(not os.listdir(os.path.join(kv, "upload")), "and both leave the phone's inbox")

        print("\nTrash")
        if "video" in photos:
            lb.call("/api/trash", {"ids": [ids["video"]]})
            check(not os.path.exists(photos["video"]["path"]) and os.listdir(os.path.join(tmp, "Trash")),
                  "trash moves the file to the test trash, not the real one")
        if "heic" in photos:
            phone_ops("00000000000004-d", [op("trash", ids["heic"])])
            check(not os.path.exists(photos["heic"]["path"]), "trash from the phone moves the file too")

        print("\nNothing reaches Cloudflare")
        try:
            lb.call("/api/phone/sync", {"force": True})
            time.sleep(1.5)
            job = lb.state()["phone"]["job"]
            check(job.get("status") == "error" and "never talks to Cloudflare" in job.get("message", ""),
                  f"phone sync refuses in test mode (said: {job.get('message')})")
        except RuntimeError as ex2:
            check("Cloudflare" in str(ex2), f"phone sync refuses in test mode ({ex2})")
    except Exception:
        FAILS.append("the test itself broke:\n" + traceback.format_exc())
        print(FAILS[-1])
    finally:
        if lb:
            lb.stop()
        if FAILS and os.environ.get("KEEP"):
            print("\nTest files kept in", tmp)
        else:
            shutil.rmtree(tmp, ignore_errors=True)
    print()
    if FAILS:
        print(f"FAILED: {len(FAILS)} of {len(FAILS) + PASSES[0]} checks")
        for f in FAILS:
            print("  - " + f)
        print("(run with KEEP=1 to keep the test folder)")
        sys.exit(1)
    print(f"OK: all {PASSES[0]} checks passed")


if __name__ == "__main__":
    main()
