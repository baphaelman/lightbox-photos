#!/usr/bin/env python3
"""Lightbox: a local photo organizer for ~/Desktop/pics.

The photos themselves are the source of truth. Stars, tags, albums, rotation
and crop are written into each file (XMP + EXIF orientation) and mirrored to
Finder tags. Everything under ~/Library/Caches/Lightbox can be thrown away.
"""
import base64
import bisect
import calendar
import colorsys
import ctypes
import ctypes.util
import hashlib
import json
import math
import os
import plistlib
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import warnings
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from PIL import Image

import share
import phone

HOME = os.path.expanduser("~")
DESKTOP = os.environ.get("LIGHTBOX_DESKTOP", os.path.join(HOME, "Desktop"))
ROOT = os.path.join(DESKTOP, "pics")
APP_DIR = os.path.dirname(os.path.abspath(__file__))
STATIC = os.path.join(APP_DIR, "static")
SUPPORT = os.environ.get("LIGHTBOX_SUPPORT", os.path.join(HOME, "Library/Application Support/Lightbox"))
CACHE = os.environ.get("LIGHTBOX_CACHE", os.path.join(HOME, "Library/Caches/Lightbox"))
TRASH_DIR = os.environ.get("LIGHTBOX_TRASH_DIR")  # tests only: move here instead of the real Trash
PORT = int(os.environ.get("LIGHTBOX_PORT", "4747"))
EXIFTOOL = shutil.which("exiftool") or "/opt/homebrew/bin/exiftool"
TESTING = DESKTOP != os.path.join(HOME, "Desktop")


def refuse_unsafe_test_mode():
    """A test server must not share anything with the real one. Pointing only some folders elsewhere would
    let a test edit the real library or overwrite the real state (shares, phone link, known photos).
    Runs before anything opens a file, so a refused test leaves no trace."""
    names = ("LIGHTBOX_DESKTOP", "LIGHTBOX_SUPPORT", "LIGHTBOX_CACHE", "LIGHTBOX_TRASH_DIR")
    if not any(os.environ.get(n) for n in names + ("LIGHTBOX_PORT",)):
        return      # the real Lightbox
    real = [os.path.join(HOME, p) for p in ("Desktop", "Library/Application Support/Lightbox",
                                            "Library/Caches/Lightbox", ".Trash")]
    real = [os.path.realpath(p) for p in real] + [os.path.realpath(os.path.join(HOME, "Desktop/pics"))]
    problems = [n + " must be set" for n in names if not os.environ.get(n)]
    for n in names:
        v = os.environ.get(n)
        if not v:
            continue
        p = os.path.realpath(v)
        for r in real:
            if p == r or p.startswith(r + os.sep) or r.startswith(p + os.sep):
                problems.append(f"{n} ({v}) overlaps the real {r}")
    if PORT == 4747:
        problems.append("LIGHTBOX_PORT must not be 4747, the real Lightbox's port")
    if problems:
        sys.stderr.write("Lightbox test mode refused to start:\n  " + "\n  ".join(problems) + "\n")
        sys.exit(2)


refuse_unsafe_test_mode()

THUMB = 512
PREVIEW = 2400

IMAGE_EXT = {".jpg", ".jpeg", ".png", ".heic", ".heif", ".tif", ".tiff", ".gif", ".webp", ".dng", ".rw2", ".arw"}
VIDEO_EXT = {".mpg", ".mpeg", ".mov", ".mp4", ".m4v", ".avi"}
XMP_WRITABLE = {".jpg", ".jpeg", ".png", ".tif", ".tiff", ".dng"}
ORIENT_WRITABLE = {".jpg", ".jpeg", ".tif", ".tiff", ".dng"}
PILLOW_OK = {".jpg", ".jpeg", ".png", ".tif", ".tiff", ".gif", ".webp"}
BRIGHTEN_OK = XMP_WRITABLE & PILLOW_OK   # where crop and brighten work: Lightbox draws these itself
EXP_MIN, EXP_MAX = -1.0, 2.5             # brighten, in stops

MONTHS = [m.lower() for m in calendar.month_name[1:]]
# tags offered in the tag picker even before any photo uses them (people's names get added by hand)
DEFAULT_TAGS = ["trees", "mountains", "water", "sky", "nature",
                "transit", "night", "pool", "graffiti", "mine", "food", "dog", "cat", "car",
                "retake", "posted"]
# a group tag also shows the photos tagged with any of its members; nothing is written into the files
DEFAULT_GROUPS = {"nature": ["trees", "mountains", "water", "sky"], "graffiti": ["mine"]}
EXPLORE_TAGS = ["street life", "architecture", "skyline"]
SERIES_TAGS = ["transit", "pool", "graffiti"]
AUTOMATIC_TAGS = set(EXPLORE_TAGS + SERIES_TAGS)
# headings the sidebar sorts tags under; tags in no category show under "Other"
DEFAULT_CATEGORIES = [
    {"name": "People", "tags": ["family"]},
    {"name": "Places", "tags": []},
    {"name": "Series", "tags": SERIES_TAGS.copy()},
    {"name": "Explore", "tags": EXPLORE_TAGS.copy()},
    {"name": "Scenes", "tags": ["nature", "night"]},
    {"name": "Subjects", "tags": ["food", "dog", "cat", "car"]},
    {"name": "Status", "tags": ["retake", "posted"]},
]
STAR_COLOR = {1: 7, 2: 6, 3: 3, 4: 2}  # Finder label colors: orange, red, purple, green
MAX_RATING = max(STAR_COLOR)
TOP_RATING = "Hard as shit"     # the rating above three stars: a label, never shown as four stars
FINDER_COLORS = {"Gray", "Green", "Purple", "Blue", "Yellow", "Red", "Orange"}

for d in (SUPPORT, CACHE, os.path.join(CACHE, "thumbs"), os.path.join(CACHE, "previews")):
    os.makedirs(d, exist_ok=True)

LOCK = threading.RLock()      # guards the in-memory index
FSLOCK = threading.RLock()    # guards anything that touches photo files on disk
INDEX = {}                    # id -> entry
STATE = {"albums": [], "migrated": False}
GEN = [0]                     # bumps whenever the photo list / folders change shape
UNDO = []
SEEN = set()                  # ids of photos you've looked at in the big view
KNOWN = set()                 # every photo that has ever been in pics ("NAME|date"), so deleted ones aren't imported again
JOB = {"kind": None, "status": "idle", "done": 0, "total": 0, "message": "", "result": None}
LOGF = open(os.path.join(SUPPORT, "lightbox.log"), "a", buffering=1)


def log(*a):
    LOGF.write(time.strftime("%Y-%m-%d %H:%M:%S ") + " ".join(str(x) for x in a) + "\n")


# ---------------------------------------------------------------- utilities

def load_json(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except Exception:
        return default


def save_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def save_state():
    save_json(os.path.join(SUPPORT, "state.json"), STATE)


def save_seen():
    save_json(os.path.join(SUPPORT, "seen.json"), sorted(SEEN))


def photo_key(name, date):
    """Same photo = same file name and same moment it was taken."""
    return f"{name.upper()}|{date or ''}"


def remember_photos():
    """Add everything now in pics to the list of photos ever seen. Call with LOCK held."""
    new = {photo_key(e["name"], e["date"]) for e in INDEX.values()} - KNOWN
    if new:
        KNOWN.update(new)
        save_json(os.path.join(SUPPORT, "known-photos.json"), sorted(KNOWN))
    if not STATE.get("screenSeeded"):
        seed_screening()
    elif new:
        # a photo that's never been in pics before is new to every album: each gets to look at it once
        for a in STATE["albums"]:
            lst = STATE["albumScreen"].setdefault(a, [])
            have = set(lst)
            lst.extend(sorted(k for k in new if k not in have))
        save_state()


# ---------------------------------------------------------------- screening new photos for albums
# Each album keeps the photos it still has to look at ("NAME|date" keys, so moves and renames of the
# folder don't matter). New photos go on every album's list; looking through them in the album's
# "screen new photos" mode takes them off. Photos already in the album never count.

def seed_screening():
    """First time: everything taken after an album's newest photo is still to screen. Call with LOCK held."""
    STATE["albumScreen"] = {}
    for a in STATE["albums"]:
        fam = set(album_family(a))
        dates = [e["date"] for e in INDEX.values() if e["date"] and set(e["albums"]) & fam]
        if not dates:
            continue
        last = max(dates)
        STATE["albumScreen"][a] = sorted(photo_key(e["name"], e["date"]) for e in INDEX.values()
                                         if e["date"] and e["date"] > last and not set(e["albums"]) & fam)
    STATE["screenSeeded"] = True
    save_state()


def screen_state():
    """album -> ids of photos it still has to look at, leaving out ones already in it. Call with LOCK held."""
    ids = {photo_key(e["name"], e["date"]): e for e in INDEX.values()}
    out = {}
    for a, keys in STATE["albumScreen"].items():
        if a not in STATE["albums"]:
            continue
        fam = set(album_family(a))
        got = [ids[k]["id"] for k in keys if k in ids and not set(ids[k]["albums"]) & fam]
        if got:
            out[a] = got
    return out


def rel_of(abspath):
    r = os.path.relpath(abspath, ROOT)
    return "" if r == "." else r


def abs_of(rel):
    return os.path.join(ROOT, rel) if rel else ROOT


def safe_folder(rel):
    """Absolute path of a folder inside ROOT, or raise."""
    p = os.path.realpath(abs_of(rel or ""))
    root = os.path.realpath(ROOT)
    if p != root and not p.startswith(root + os.sep):
        raise ValueError("folder is outside pics")
    if not os.path.isdir(p):
        raise ValueError("no such folder")
    return p


def clean_name(name):
    name = re.sub(r"\s+", " ", (name or "").replace("/", "-").replace(":", "-")).strip()
    if not name or name.startswith(".") or name in ("..",):
        raise ValueError("that name won't work")
    return name


def unique_path(folder, name):
    base, ext = os.path.splitext(name)
    p = os.path.join(folder, name)
    n = 2
    while os.path.exists(p):
        p = os.path.join(folder, f"{base} ({n}){ext}")
        n += 1
    return p


def natural_key(s):
    return [int(t) if t.isdigit() else t.lower() for t in re.split(r"(\d+)", s)]


def folder_sort_key(name):
    low = name.lower()
    m = re.match(r"^([a-z]+)\s+(\d{4})$", low)
    if m and m.group(1) in MONTHS:
        return (0, int(m.group(2)), MONTHS.index(m.group(1)), [])
    if low in MONTHS:                      # pics/2026/december
        return (0, 0, MONTHS.index(low), [])
    m = re.match(r"^(\d+)", low)
    if m:
        return (1, int(m.group(1)), 0, natural_key(low))
    if low == "other":
        return (3, 0, 0, [])
    return (2, 0, 0, natural_key(low))


def path_sort_key(rel):
    parts = rel.split("/")
    return [folder_sort_key(p) for p in parts[:-1]] + [(9, 0, 0, natural_key(parts[-1]))]


def month_of(rel):
    """The month folder a photo is in: "2026/december" (pics/<year>/<month>/…)."""
    parts = rel.split("/")
    if len(parts) >= 3 and re.match(r"^\d{4}$", parts[0]) and parts[1].lower() in MONTHS:
        return parts[0] + "/" + parts[1]
    return None


def month_folder(y, mo):
    """Where photos taken in month mo of year y live."""
    return os.path.join(ROOT, str(y), MONTHS[mo - 1])


def kind_of(name):
    ext = os.path.splitext(name)[1].lower()
    if ext in IMAGE_EXT:
        return "image"
    if ext in VIDEO_EXT:
        return "video"
    return None


def move_to_trash(paths):
    paths = [p for p in paths if os.path.lexists(p)]
    if not paths:
        return
    if TRASH_DIR:
        os.makedirs(TRASH_DIR, exist_ok=True)
        for p in paths:
            shutil.move(p, unique_path(TRASH_DIR, os.path.basename(p)))
        return
    for i in range(0, len(paths), 200):
        r = subprocess.run(["/usr/bin/trash", *paths[i:i + 200]], capture_output=True, text=True)
        if r.returncode != 0:
            raise RuntimeError("Couldn't move to Trash: " + (r.stderr or r.stdout).strip())


def remove_empty_dir(path):
    """Remove a folder if it only holds .DS_Store files. Returns True if removed."""
    if not os.path.isdir(path):
        return False
    for dirpath, dirnames, filenames in os.walk(path, topdown=False):
        for f in filenames:
            if f != ".DS_Store":
                return False
    for dirpath, dirnames, filenames in os.walk(path, topdown=False):
        for f in filenames:
            os.remove(os.path.join(dirpath, f))
        os.rmdir(dirpath)
    return True


# ---------------------------------------------------------------- exiftool

class ExifTool:
    def __init__(self):
        self.lock = threading.Lock()
        self.p = None

    def _start(self):
        self.err = open(os.path.join(SUPPORT, "exiftool.log"), "a")
        self.p = subprocess.Popen(
            [EXIFTOOL, "-stay_open", "True", "-@", "-"],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=self.err)

    def run(self, args):
        # exiftool reads one argument per line here, so a line break inside a file or tag name would smuggle in
        # options of its own (some run Perl). Names from the phone or a card can't be trusted to be clean.
        if any("\n" in a or "\r" in a for a in args):
            raise ValueError("a name with a line break in it can't go to exiftool")
        with self.lock:
            if self.p is None or self.p.poll() is not None:
                self._start()
            payload = "\n".join(args) + "\n-execute\n"
            self.p.stdin.write(payload.encode("utf-8"))
            self.p.stdin.flush()
            out = []
            while True:
                line = self.p.stdout.readline()
                if not line:
                    self.p = None
                    raise RuntimeError("exiftool stopped")
                if line.strip() == b"{ready}":
                    break
                out.append(line)
            return b"".join(out).decode("utf-8", "replace")


ET = ExifTool()

READ_TAGS = ["-XMP-xmp:Rating", "-XMP-dc:Subject", "-IFD0:Orientation", "-DateTimeOriginal", "-CreateDate",
             "-Model", "-ImageWidth", "-ImageHeight", "-XMP-crs:HasCrop", "-XMP-crs:CropTop",
             "-XMP-crs:CropLeft", "-XMP-crs:CropBottom", "-XMP-crs:CropRight", "-XMP-crs:Exposure2012"]


def exif_read(paths):
    out = {}
    for i in range(0, len(paths), 250):
        chunk = paths[i:i + 250]
        txt = ET.run(["-j", "-n", "-fast2", "-m", *READ_TAGS, *chunk])
        try:
            data = json.loads(txt) if txt.strip() else []
        except ValueError:
            data = []
        for d in data:
            out[d.get("SourceFile")] = d
    return out


def parse_date(v):
    if not v or not isinstance(v, str):
        return None
    m = re.match(r"(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)", v)
    if not m or m.group(1) == "0000":
        return None
    return "{}-{}-{}T{}:{}:{}".format(*m.groups())


# ---------------------------------------------------------------- Finder tags

_libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
_libc.getxattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_int]
_libc.getxattr.restype = ctypes.c_ssize_t
_libc.setxattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_int]
_libc.setxattr.restype = ctypes.c_int
_libc.removexattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_int]
_libc.removexattr.restype = ctypes.c_int
TAGS_X = "com.apple.metadata:_kMDItemUserTags"
INFO_X = "com.apple.FinderInfo"


def getx(path, name):
    p, n = path.encode(), name.encode()
    size = _libc.getxattr(p, n, None, 0, 0, 0)
    if size < 0:
        return None
    buf = ctypes.create_string_buffer(size)
    r = _libc.getxattr(p, n, buf, size, 0, 0)
    return buf.raw[:r] if r >= 0 else None


def setx(path, name, data):
    p, n = path.encode(), name.encode()
    if data is None:
        _libc.removexattr(p, n, 0)
    else:
        _libc.setxattr(p, n, data, len(data), 0, 0)


def read_finder_tags(path):
    raw = getx(path, TAGS_X)
    if not raw:
        return []
    try:
        return [str(t).split("\n")[0] for t in plistlib.loads(raw)]
    except Exception:
        return []


def finder_mirror(rating, tags, albums):
    out = []
    if rating == MAX_RATING:
        out.append(TOP_RATING + "\n" + str(STAR_COLOR[rating]))
    elif rating > 0:
        out.append("★" * rating + "\n" + str(STAR_COLOR[rating]))
    elif rating < 0:
        out.append("rejected\n1")
    out += list(tags)
    out += ["album: " + a for a in albums]
    return out


def write_finder_tags(path, rating, tags, albums):
    lst = finder_mirror(rating, tags, albums)
    setx(path, TAGS_X, plistlib.dumps(lst, fmt=plistlib.FMT_BINARY) if lst else None)
    # Keep the legacy color label (what shows the dot in Finder) in step.
    color = STAR_COLOR.get(rating, 1 if rating < 0 else 0)
    info = bytearray(getx(path, INFO_X) or b"\0" * 32)
    if len(info) == 32:
        info[9] = (info[9] & ~0x0E) | (color << 1)
        setx(path, INFO_X, None if not any(info) else bytes(info))


def parse_finder(names):
    """Finder tag names -> (rating or None, tags, albums)."""
    rating, tags, albums = None, [], []
    for n in names:
        if n == TOP_RATING:
            rating = MAX_RATING
        elif len(n) in STAR_COLOR and n == "★" * len(n):     # "★★★★" is the old spelling of TOP_RATING
            rating = max(rating or 0, len(n))
        elif n == "rejected":
            rating = -1 if rating is None else rating
        elif n == "Red":
            rating = max(rating or 0, 2)
        elif n == "Orange":
            rating = max(rating or 0, 1)
        elif n in FINDER_COLORS:
            continue
        elif n.startswith("album: "):
            albums.append(n[7:])
        else:
            tags.append(n)
    return rating, tags, albums


# ---------------------------------------------------------------- the index

def new_entry(abspath, st, x, finder):
    name = os.path.basename(abspath)
    rel = rel_of(abspath)
    xr = x.get("Rating")
    subj = x.get("Subject")
    if subj is None:
        subj = []
    elif not isinstance(subj, list):
        subj = [subj]
    subj = [str(s) for s in subj]
    xtags = [s for s in subj if not s.startswith("album: ")]
    xalbums = [s[7:] for s in subj if s.startswith("album: ")]
    rating = int(xr) if isinstance(xr, (int, float)) else 0
    rating = max(-1, min(MAX_RATING, rating))
    tags, albums = xtags, xalbums
    dirty = False
    if finder:
        if finder != [t.split("\n")[0] for t in finder_mirror(rating, tags, albums)]:
            fr, ft, fa = parse_finder(finder)
            if fr is not None:
                rating = fr
            tags = list(dict.fromkeys(xtags + ft))
            albums = list(dict.fromkeys(xalbums + fa))
            dirty = True
    crop = None
    if x.get("HasCrop") in (True, "True", 1, "1"):
        try:
            crop = [float(x["CropTop"]), float(x["CropLeft"]), float(x["CropBottom"]), float(x["CropRight"])]
            if not (0 <= crop[0] < crop[2] <= 1 and 0 <= crop[1] < crop[3] <= 1):
                crop = None
        except Exception:
            crop = None
    exp = 0
    if os.path.splitext(name)[1].lower() in BRIGHTEN_OK and x.get("Exposure2012") is not None:
        try:
            v = float(x["Exposure2012"])
            exp = round(max(-5.0, min(5.0, v)), 2) if math.isfinite(v) else 0
        except Exception:
            exp = 0
    o = x.get("Orientation")
    e = {
        "id": str(st.st_ino),
        "rel": rel,
        "name": name,
        "folder": os.path.dirname(rel),
        "kind": kind_of(name),
        "w": int(x.get("ImageWidth") or 0),
        "h": int(x.get("ImageHeight") or 0),
        "o": int(o) if isinstance(o, (int, float)) and 1 <= int(o) <= 8 else 1,
        "date": parse_date(x.get("DateTimeOriginal")) or parse_date(x.get("CreateDate")),
        "camera": x.get("Model") or "",
        "rating": rating,
        "tags": tags,
        "albums": albums,
        "crop": crop,
        "exp": exp,
        "sig": [st.st_size, st.st_mtime_ns, st.st_ctime_ns],
    }
    return e, dirty


def refresh_sig(e):
    try:
        st = os.stat(abs_of(e["rel"]))
        e["sig"] = [st.st_size, st.st_mtime_ns, st.st_ctime_ns]
    except OSError:
        pass


FOLDERS = [""]


def scan():
    """Walk pics/, re-read any file that changed since we last saw it."""
    with FSLOCK:
        found = {}
        folders = [""]
        for dirpath, dirnames, filenames in os.walk(ROOT):
            dirnames[:] = [d for d in dirnames if not d.startswith(".")]
            for d in dirnames:
                folders.append(rel_of(os.path.join(dirpath, d)))
            for fn in filenames:
                if fn.startswith(".") or not kind_of(fn):
                    continue
                p = os.path.join(dirpath, fn)
                try:
                    found[p] = os.stat(p)
                except OSError:
                    pass
        with LOCK:
            by_rel = {e["rel"]: e for e in INDEX.values()}
            busy = PENDING | WRITING
        keep, to_read = {}, []
        for p, st in found.items():
            rel = rel_of(p)
            e = by_rel.get(rel)
            sig = [st.st_size, st.st_mtime_ns, st.st_ctime_ns]
            if e and e["id"] == str(st.st_ino) and (e["sig"] == sig or e["id"] in busy):
                keep[e["id"]] = e
                continue
            old = INDEX.get(str(st.st_ino))
            if old and old["id"] in busy:
                old.update(rel=rel, name=os.path.basename(p), folder=os.path.dirname(rel))
                keep[old["id"]] = old
                continue
            to_read.append(p)
        meta = exif_read(to_read) if to_read else {}
        dirty = []
        for p in to_read:
            st = found[p]
            e, d = new_entry(p, st, meta.get(p, {}), read_finder_tags(p))
            # An editor can replace pixels in place without changing dimensions or EXIF.
            # Lightbox's own tag writes already refresh sig, so they keep the existing key.
            old = INDEX.get(e["id"])
            if old and old["sig"][:2] != e["sig"][:2]:
                e["_revision"] = st.st_mtime_ns
            elif old and "_revision" in old:
                e["_revision"] = old["_revision"]
            keep[e["id"]] = e
            if d:
                dirty.append(e["id"])
        with LOCK:
            changed = set(keep) != set(INDEX) or bool(to_read) or folders != FOLDERS
            INDEX.clear()
            INDEX.update(keep)
            FOLDERS[:] = sorted(folders, key=path_sort_key_folder)
            for a in {a for e in INDEX.values() for a in e["albums"]}:
                if a not in STATE["albums"]:
                    STATE["albums"].append(a)
            if not STATE.get("seenSeeded"):
                SEEN.update(INDEX)
                STATE["seenSeeded"] = True
                save_state()
                save_seen()
            elif SEEN - set(INDEX):
                SEEN.intersection_update(INDEX)
                save_seen()
            for k in ("suggestions", "dismissed", "photoPeople"):
                gone = [i for i in STATE.get(k, {}) if i not in INDEX]
                for i in gone:
                    STATE[k].pop(i)
                if gone:
                    save_state()
            for k in ("guesses",):
                for t, d in STATE.get(k, {}).items():
                    for i in [i for i in d if i not in INDEX]:
                        d.pop(i)
            if changed:
                GEN[0] += 1
                persist_index()
            remember_photos()
        # Before the one-time tidy-up is approved, never touch files on our own.
        if STATE.get("migrated") or not migration_needed():
            for i in dirty:
                enqueue_write(i)
        if to_read:
            log(f"scan: read {len(to_read)} files, {len(INDEX)} total")
            VISUAL_DIRTY.set()
        THUMBER.submit(pregenerate)


def path_sort_key_folder(rel):
    return [folder_sort_key(p) for p in rel.split("/")] if rel else []


def persist_index():
    save_json(os.path.join(CACHE, "index.json"), list(INDEX.values()))


def thumb_key(e):
    s = f"{e['id']}|{e['o']}|{e['crop']}|{e['w']}x{e['h']}|{e['date']}|{e['sig'][0] if e['kind'] != 'image' else ''}"
    if "_revision" in e:
        s += f"|{e['_revision']}"
    if e.get("exp"):      # only when brightened, so untouched photos keep their key
        s += f"|exp{e['exp']}"
    return hashlib.md5(s.encode()).hexdigest()[:12]


def oriented(w, h, o):
    return (h, w) if o in (5, 6, 7, 8) else (w, h)


def raw_to_disp(c, o):
    """crop rect (top,left,bottom,right in raw pixel space) -> [x0,y0,x1,y1] on the displayed image."""
    t, l, b, r = c
    pts = [(l, t), (r, b)]
    out = []
    for x, y in pts:
        if o == 3:
            u, v = 1 - x, 1 - y
        elif o == 6:
            u, v = 1 - y, x
        elif o == 8:
            u, v = y, 1 - x
        else:
            u, v = x, y
        out.append((u, v))
    (u0, v0), (u1, v1) = out
    return [min(u0, u1), min(v0, v1), max(u0, u1), max(v0, v1)]


def disp_to_raw(c, o):
    x0, y0, x1, y1 = c
    out = []
    for u, v in ((x0, y0), (x1, y1)):
        if o == 3:
            x, y = 1 - u, 1 - v
        elif o == 6:
            x, y = v, 1 - u
        elif o == 8:
            x, y = 1 - v, u
        else:
            x, y = u, v
        out.append((x, y))
    (xa, ya), (xb, yb) = out
    return [round(min(ya, yb), 5), round(min(xa, xb), 5), round(max(ya, yb), 5), round(max(xa, xb), 5)]


def client(e):
    w, h = oriented(e["w"], e["h"], e["o"])
    dc = raw_to_disp(e["crop"], e["o"]) if e["crop"] else None
    if dc:
        w, h = round(w * (dc[2] - dc[0])), round(h * (dc[3] - dc[1]))
    ext = os.path.splitext(e["name"])[1].lower()
    key = thumb_key(e)
    recognition = PRINTS.get(e["id"], {})
    return {
        "id": e["id"], "rel": e["rel"], "name": e["name"], "folder": e["folder"], "kind": e["kind"],
        "date": e["date"], "camera": e["camera"], "rating": e["rating"], "tags": e["tags"],
        "albums": e["albums"], "crop": dc, "w": w, "h": h, "tk": key,
        "visual": [word for word in visual_terms(recognition.get("labels", {}))
                   if word not in STATE["dismissed"].get(e["id"], ())] if recognition.get("k") == key else [],
        "fw": oriented(e["w"], e["h"], e["o"])[0], "fh": oriented(e["w"], e["h"], e["o"])[1],
        "month": month_of(e["rel"]), "sort": e.get("_sort", 0),
        "seen": e["id"] in SEEN or e["rating"] != 0,
        "sugg": STATE["suggestions"].get(e["id"], []),
        # someone is in the frame, even facing away: a face, or Apple sees a person
        "person": bool((FACES.get(e["id"]) or {}).get("faces")) or (
            recognition.get("k") == key and recognition.get("labels", {}).get("people", 0) >= 0.12),
        "skipNearby": STATE.get("photoPeople", {}).get(e["id"], []) + STATE["dismissed"].get(e["id"], []),
        "canRotate": ext in ORIENT_WRITABLE, "canCrop": ext in XMP_WRITABLE and ext in PILLOW_OK,
        "exp": round(e.get("exp") or 0, 2), "canBrighten": ext in BRIGHTEN_OK,
    }


def full_state():
    with LOCK:
        ordered = sorted(INDEX.values(), key=lambda e: path_sort_key(e["rel"]))
        for i, e in enumerate(ordered):
            e["_sort"] = i
        albums = sorted(STATE["albums"], key=str.lower)
        return {
            "gen": GEN[0],
            "visualPending": visual_pending(),
            "root": ROOT,
            "photos": [client(e) for e in ordered],
            "folders": list(FOLDERS),
            "albums": albums,
            "albumParent": STATE["albumParent"],
            "albumDesc": STATE["albumDesc"],
            "albumDrafts": STATE["albumDrafts"],
            "albumUsed": STATE["albumUsed"],
            "albumScreen": screen_state(),
            "tagDesc": STATE["tagDesc"],
            "knownTags": list(STATE["knownTags"]),
            "tagGroups": STATE["tagGroups"],
            "tagCategories": STATE["tagCategories"],
            "currentLocation": STATE.get("currentLocation", ""),
            "lastImport": STATE.get("lastImport", []),
            "teach": teach_state(),
            "facesWaiting": STATE.get("facesWaiting", 0),
            "pending": len(PENDING) + len(WRITING),
            "canUndo": UNDO[-1][0] if UNDO else None,
            "migration": not STATE.get("migrated") and migration_needed(),
            "testing": TESTING,
            "shares": share.client_state(),
            "phone": phone.client_state(),
            "backup": backup_status(),
        }


# ---------------------------------------------------------------- writing to files

PENDING = set()
WRITING = set()
PCOND = threading.Condition()


LAST_EDIT = [0.0]       # when a photo last got something to write; the backup waits for a quiet spell


def enqueue_write(i):
    LAST_EDIT[0] = time.time()
    with LOCK:
        if i in INDEX:
            tidy_tags(INDEX[i])
    with PCOND:
        PENDING.add(i)
        PCOND.notify()


def write_meta_to_file(path, rating, tags, albums, o=None, crop="skip", exp="skip"):
    ext = os.path.splitext(path)[1].lower()
    if ext in XMP_WRITABLE:
        # in place keeps the file's identity (our id is its inode) and its Finder info
        args = ["-overwrite_original_in_place", "-P", "-n", "-m"]
        args.append(f"-XMP-xmp:Rating={rating}" if rating else "-XMP-xmp:Rating=")
        subj = list(tags) + ["album: " + a for a in albums]
        args += [f"-XMP-dc:Subject={s}" for s in subj] if subj else ["-XMP-dc:Subject="]
        if o is not None and ext in ORIENT_WRITABLE:
            args.append(f"-IFD0:Orientation={o}")
        if crop != "skip":
            if crop:
                t, l, b, r = crop
                args += ["-XMP-crs:HasCrop=True", f"-XMP-crs:CropTop={t}", f"-XMP-crs:CropLeft={l}",
                         f"-XMP-crs:CropBottom={b}", f"-XMP-crs:CropRight={r}", "-XMP-crs:CropAngle=0"]
            else:
                args += ["-XMP-crs:HasCrop=", "-XMP-crs:CropTop=", "-XMP-crs:CropLeft=",
                         "-XMP-crs:CropBottom=", "-XMP-crs:CropRight=", "-XMP-crs:CropAngle="]
        if exp != "skip" and ext in BRIGHTEN_OK:
            # Lightroom's exposure setting, so the brightening travels with the file
            args.append(f"-XMP-crs:Exposure2012={exp}" if exp else "-XMP-crs:Exposure2012=")
        ET.run(args + [path])
    write_finder_tags(path, rating, tags, albums)


def writer_loop():
    while True:
        with PCOND:
            while not PENDING:
                PCOND.wait()
        time.sleep(0.25)  # let quick repeated key presses settle into one write
        with PCOND:
            batch = list(PENDING)
            PENDING.clear()
            WRITING.update(batch)
        for i in batch:
            with FSLOCK:
                with LOCK:
                    e = INDEX.get(i)
                    snap = json.loads(json.dumps(e)) if e else None
                if snap:
                    try:
                        write_meta_to_file(abs_of(snap["rel"]), snap["rating"], snap["tags"], snap["albums"],
                                           snap["o"], snap["crop"], snap.get("exp") or 0)
                    except Exception:
                        log("write failed", snap["rel"], traceback.format_exc())
                    with LOCK:
                        if i in INDEX:
                            refresh_sig(INDEX[i])
            with PCOND:
                WRITING.discard(i)
        with LOCK:
            persist_index()


# ---------------------------------------------------------------- images

THUMBER = ThreadPoolExecutor(max_workers=3)
RENDER_LOCKS = {}
RLOCK = threading.Lock()

TRANSPOSE = {2: [Image.FLIP_LEFT_RIGHT], 3: [Image.ROTATE_180], 4: [Image.FLIP_TOP_BOTTOM],
             5: [Image.TRANSPOSE], 6: [Image.ROTATE_270], 7: [Image.TRANSVERSE], 8: [Image.ROTATE_90]}


def quicklook(path, size):
    tmp = tempfile.mkdtemp(prefix="lightbox-")
    try:
        subprocess.run(["qlmanage", "-t", "-s", str(size), "-o", tmp, path], capture_output=True, timeout=60)
        for f in os.listdir(tmp):
            im = Image.open(os.path.join(tmp, f))
            im.load()
            return im
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
    return None


# ---- brighten: exposure in stops, kept in the file as Lightroom's crs:Exposure2012 and drawn here

SRGB_TO_LIN = [i / 255 / 12.92 if i <= 10 else ((i / 255 + 0.055) / 1.055) ** 2.4 for i in range(256)]
EXP_KNEE = 0.6        # linear level where brightened highlights start rolling off instead of clipping
AUTO_TARGET = 0.12    # auto lifts the photo's median brightness (linear) towards this
AUTO_BLOWN = 0.04     # ...but backs off while more than this share of the picture would newly turn white
_EXP_LUTS = {}


def lin_to_srgb(y):
    return 12.92 * y if y <= 0.0031308 else 1.055 * y ** (1 / 2.4) - 0.055


def exposure_fn(exp):
    """linear -> linear for exp stops: times 2^exp; above the knee the highlights roll off smoothly so the
    brightest input lands exactly on white. 0 changes nothing; below 0 it just darkens."""
    g = 2.0 ** exp
    if g <= 1:
        return lambda y: y * g
    k = EXP_KNEE
    s = (g - k) / (1 - k)     # the roll-off has to start at this slope to join the straight part smoothly
    lo, hi = 1e-9, 2 * s + 2
    for _ in range(60):       # a / (1 - e^-a) = s
        a = (lo + hi) / 2
        lo, hi = (a, hi) if a / -math.expm1(-a) < s else (lo, a)
    a = (lo + hi) / 2
    norm = -math.expm1(-a)

    def f(y):
        y *= g
        return y if y <= k else k + (1 - k) * -math.expm1(-a * (y - k) / (g - k)) / norm
    return f


def exposure_lut(exp):
    lut = _EXP_LUTS.get(exp)
    if lut is None:
        f = exposure_fn(exp)
        lut = [max(0, min(255, round(lin_to_srgb(f(SRGB_TO_LIN[i])) * 255))) for i in range(256)]
        _EXP_LUTS[exp] = lut
    return lut


def apply_exposure(im, exp):
    if not exp:
        return im
    if im.mode != "RGB":
        im = im.convert("RGB")
    return im.point(exposure_lut(exp) * 3)


def auto_exposure(e):
    """How far to brighten a photo so it looks normally lit: its median brightness is lifted towards
    AUTO_TARGET, in thirds of a stop, never darker and at most EXP_MAX, backing off while that would turn
    more than AUTO_BLOWN of the picture newly white. Measured on the photo as shown (cropped), unbrightened."""
    im = render(e, 256, use_exp=False)
    im.thumbnail((128, 128))
    lr, lg, lb = ([c * v for v in SRGB_TO_LIN] for c in (0.2126, 0.7152, 0.0722))
    r, g, b = im.split()
    L = sorted(lr[x] + lg[y] + lb[z] for x, y, z in zip(r.getdata(), g.getdata(), b.getdata()))
    n = len(L)
    if not n:
        return 0
    ev = math.log2(AUTO_TARGET / max(L[n // 2], 1e-4))
    steps = max(0, min(round(EXP_MAX * 3) + 1, math.floor(ev * 3 + 0.5)))
    not_white = bisect.bisect_left(L, SRGB_TO_LIN[235])
    white = SRGB_TO_LIN[245]
    while steps > 0:
        f = exposure_fn(min(EXP_MAX, steps / 3))
        lo, hi = 0.0, 1.0
        for _ in range(30):   # the darkest level that comes out nearly white
            m = (lo + hi) / 2
            lo, hi = (m, hi) if f(m) < white else (lo, m)
        if not_white - bisect.bisect_left(L, hi) <= AUTO_BLOWN * n:
            break
        steps -= 1
    return round(min(EXP_MAX, steps / 3), 2)


def render(e, size, use_crop=True, use_exp=True):
    path = abs_of(e["rel"])
    ext = os.path.splitext(path)[1].lower()
    im = None
    if ext in PILLOW_OK:
        try:
            im = Image.open(path)
            im.draft("RGB", (size, size))
            im = im.convert("RGB")
            if use_crop and e["crop"]:
                t, l, b, r = e["crop"]
                W, H = im.size
                im = im.crop((round(l * W), round(t * H), round(r * W), round(b * H)))
            for op in TRANSPOSE.get(e["o"], []):
                im = im.transpose(op)
        except Exception:
            im = None
    if im is None:
        im = quicklook(path, size)
        if im is None:
            im = Image.new("RGB", (size, size * 3 // 4), (40, 40, 40))
        im = im.convert("RGB")
    im.thumbnail((size, size), Image.BICUBIC)
    if use_exp and e.get("exp"):
        im = apply_exposure(im, e["exp"])
    return im


def cached_image(e, kind):
    key = thumb_key(e)
    if kind == "thumb":
        path, size, crop = os.path.join(CACHE, "thumbs", key + ".jpg"), THUMB, True
    elif kind == "preview":
        path, size, crop = os.path.join(CACHE, "previews", key + ".jpg"), PREVIEW, True
    else:
        path, size, crop = os.path.join(CACHE, "previews", key + "-full.jpg"), PREVIEW, False
    if os.path.exists(path):
        return path
    with RLOCK:
        lk = RENDER_LOCKS.setdefault(path, threading.Lock())
    with lk:
        if not os.path.exists(path):
            im = render(e, size, crop)
            tmp = path + f".{threading.get_ident()}.tmp"
            im.save(tmp, "JPEG", quality=82 if kind == "thumb" else 88)
            os.replace(tmp, path)
    with RLOCK:
        RENDER_LOCKS.pop(path, None)
    return path



# ---- sending photos to other apps (Messages, Mail, Finder): ready-to-send copies, by drag or clipboard
SEND_MAX = 4096
SEND_POOL = ThreadPoolExecutor(max_workers=4)


def send_file_for(e):
    """A file another app can take as is: videos as they are, photos as a JPEG with
    Lightbox's crop and turn applied (full size, up to 4096 px), date and camera kept."""
    src = abs_of(e["rel"])
    if e["kind"] != "image":
        return src
    stem = os.path.splitext(e["name"])[0]
    d = os.path.join(CACHE, "send", thumb_key(e))
    out = os.path.join(d, stem + ".jpg")
    if os.path.exists(out):
        os.utime(d)
        return out
    os.makedirs(d, exist_ok=True)
    im = render(e, SEND_MAX)
    exif = None
    if os.path.splitext(src)[1].lower() in PILLOW_OK:
        try:
            exif = Image.open(src).getexif()
            exif[0x0112] = 1  # already turned upright
        except Exception:
            exif = None
    tmp = out + f".{threading.get_ident()}.tmp"
    try:
        im.save(tmp, "JPEG", quality=92, exif=exif) if exif else im.save(tmp, "JPEG", quality=92)
    except Exception:
        im.save(tmp, "JPEG", quality=92)
    os.replace(tmp, out)
    return out


def prune_send_cache():
    d = os.path.join(CACHE, "send")
    cutoff = time.time() - 3 * 86400
    for k in os.listdir(d) if os.path.isdir(d) else []:
        p = os.path.join(d, k)
        try:
            if os.path.getmtime(p) < cutoff:
                shutil.rmtree(p, ignore_errors=True)
        except OSError:
            pass


COPYFILES_SRC = os.path.join(APP_DIR, "tools", "copyfiles.swift")
COPYFILES_BIN = os.path.join(CACHE, "bin", "copyfiles")
COPY_LOCK = threading.Lock()
CLIP_COUNT_JS = """ObjC.import('AppKit');
const pb = $.NSPasteboard.generalPasteboard;
String(pb.readObjectsForClassesOptions($([$.NSURL]), $({})).count);"""


def copyfiles_bin():
    """The clipboard helper, built from tools/copyfiles.swift the first time it's needed."""
    if os.path.exists(COPYFILES_BIN) and os.path.getmtime(COPYFILES_BIN) >= os.path.getmtime(COPYFILES_SRC):
        return COPYFILES_BIN
    os.makedirs(os.path.dirname(COPYFILES_BIN), exist_ok=True)
    tmp = COPYFILES_BIN + f".{threading.get_ident()}.tmp"
    subprocess.run(["/usr/bin/swiftc", "-O", COPYFILES_SRC, "-o", tmp], check=True, capture_output=True, timeout=600)
    os.replace(tmp, COPYFILES_BIN)
    return COPYFILES_BIN


def copy_photos(ids):
    with LOCK:
        es = [json.loads(json.dumps(INDEX[i])) for i in ids if i in INDEX]
    if not es:
        raise ValueError("No photos to copy")
    prune_send_cache()
    files = list(SEND_POOL.map(send_file_for, es))
    # the copies were made several at a time; give them file times in reading order, a second apart
    # (setting a time earlier than a file's creation moves its creation time too), for apps that sort by them
    base = time.time() - 86400 - len(files)
    for i, f in enumerate(files):
        if f.startswith(os.path.join(CACHE, "send") + os.sep):
            os.utime(f, (base + i, base + i))
    with COPY_LOCK:
        p = subprocess.Popen([copyfiles_bin(), *files], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            if p.stdout.readline().strip() != "ok":
                raise RuntimeError("Couldn't put the photos on the clipboard")
            # reading them back from another process is what makes the clipboard keep every file
            r = subprocess.run(["osascript", "-l", "JavaScript", "-e", CLIP_COUNT_JS], capture_output=True, text=True, timeout=30)
            got = int(r.stdout.strip() or 0)
        finally:
            p.terminate()
            p.wait(timeout=5)
    if got != len(files):
        raise RuntimeError(f"Only {got} of {len(files)} photos made it onto the clipboard. Try again?")
    return {"count": len(files)}


PREGEN = threading.Lock()


def pregenerate():
    if not PREGEN.acquire(blocking=False):
        return
    try:
        _pregenerate()
    finally:
        PREGEN.release()


def _pregenerate():
    with LOCK:
        entries = list(INDEX.values())
    for e in entries:
        if not os.path.exists(os.path.join(CACHE, "thumbs", thumb_key(e) + ".jpg")):
            try:
                cached_image(e, "thumb")
            except Exception:
                log("thumb failed", e["rel"], traceback.format_exc())


def prune_cache():
    d = os.path.join(CACHE, "previews")
    files = sorted((os.path.join(d, f) for f in os.listdir(d)), key=lambda p: os.path.getatime(p))
    for p in files[:-2500]:
        try:
            os.remove(p)
        except OSError:
            pass


# ---------------------------------------------------------------- operations

def push_undo(label, inverse):
    if inverse:
        UNDO.append((label, inverse))
        del UNDO[:-100]


def snap(e):
    d = {k: json.loads(json.dumps(e[k])) for k in ("rating", "tags", "albums", "o", "crop")}
    d["exp"] = e.get("exp") or 0
    return d


def canon_tag(t):
    t = re.sub(r"\s+", " ", t).strip()
    for e in INDEX.values():
        for x in e["tags"]:
            if x.lower() == t.lower():
                return x
    for x in STATE["knownTags"]:
        if x.lower() == t.lower():
            return x
    return t


def tag_state_undo():
    return ("state", {"knownTags": list(STATE["knownTags"]),
                      "photoPeople": {i: list(ts) for i, ts in STATE.get("photoPeople", {}).items()},
                      "currentLocation": STATE.get("currentLocation", ""),
                      "importPlaces": dict(STATE.get("importPlaces", {})),
                      "tagGroups": json.loads(json.dumps(STATE["tagGroups"])),
                      "tagCategories": json.loads(json.dumps(STATE["tagCategories"])),
                      "tagDesc": dict(STATE["tagDesc"])})


def album_state_undo():
    return ("state", {"albums": list(STATE["albums"]),
                      "albumParent": dict(STATE["albumParent"]),
                      "albumDesc": dict(STATE["albumDesc"]),
                      "albumDrafts": dict(STATE["albumDrafts"]),
                      "albumUsed": dict(STATE["albumUsed"]),
                      "albumScreen": {a: list(k) for a, k in STATE["albumScreen"].items()}})


def album_family(a):
    """The album and every album inside it, at any depth."""
    out, todo = [], [a]
    while todo:
        x = todo.pop()
        if x in out:
            continue
        out.append(x)
        todo += [c for c, par in STATE["albumParent"].items() if par == x]
    return out


def drop_album_links(old, new=None):
    """Rename (or, with no new name, remove) an album in the nesting and descriptions.
    Albums that were inside a removed album move up to where it was."""
    par = STATE["albumParent"]
    up = par.pop(old, None)
    for c, p in list(par.items()):
        if p == old:
            if new:
                par[c] = new
            elif up:
                par[c] = up
            else:
                par.pop(c)
    if new:
        if up and up != new:
            par.setdefault(new, up)
        for k in ("albumDesc", "albumUsed", "albumDrafts", "albumScreen"):
            if old in STATE[k]:
                STATE[k].setdefault(new, STATE[k][old])
    for k in ("albumDesc", "albumUsed", "albumDrafts", "albumScreen"):
        STATE[k].pop(old, None)
    for p, b in STATE["albumDrafts"].items():
        if b == old:
            STATE["albumDrafts"][p] = new or ""
    fix_album_links()


def fix_album_links():
    """No album inside itself, inside a loop, or inside an album that's gone."""
    par = STATE["albumParent"]
    names = set(STATE["albums"])
    for c in list(par):
        if c not in names or par[c] not in names or par[c] == c:
            par.pop(c)
    for c in list(par):
        seen, x = set(), c
        while x in par and x not in seen:
            seen.add(x)
            x = par[x]
        if x == c:
            par.pop(c)
    drafts = STATE["albumDrafts"]
    for p in list(drafts):
        if p not in names:
            drafts.pop(p)
        elif drafts[p] and (drafts[p] not in names or par.get(drafts[p]) != p):
            drafts[p] = ""


# An album can hold post drafts (Instagram): each album inside is a draft. Using a draft tags its photos
# "posted" and moves it into the "posted" album inside, so the drafts list only shows what's still to come.
POSTED = "posted"


def posted_bin(parent):
    """The album inside parent where used drafts go, made if needed. Call with LOCK held."""
    b = STATE["albumDrafts"].get(parent)
    if b and b in STATE["albums"] and STATE["albumParent"].get(b) == parent:
        return b
    b = POSTED
    if canon_album(b) in STATE["albums"] and STATE["albumParent"].get(canon_album(b)) != parent:
        b = f"{POSTED} ({parent})"
    b = canon_album(b)
    if b not in STATE["albums"]:
        STATE["albums"].append(b)
    STATE["albumParent"][b] = parent
    STATE["albumDrafts"][parent] = b
    return b


def set_posted_tag(albums, on, inverse):
    """Give the photos in these albums the posted tag, or take it away. Call with LOCK held."""
    tag = canon_tag(POSTED)
    if on and tag not in STATE["knownTags"]:
        inverse.append(tag_state_undo())
        STATE["knownTags"].append(tag)
    files = []
    for e in INDEX.values():
        if not set(e["albums"]) & set(albums) or (tag in e["tags"]) == on:
            continue
        inverse.append(("meta", e["id"], snap(e)))
        e["tags"] = e["tags"] + [tag] if on else [t for t in e["tags"] if t != tag]
        files.append(e["rel"])
        enqueue_write(e["id"])
    return files


def record_change(what, files):
    """Keep a plain record of bulk changes, so they can be traced or put back even after a restart."""
    with open(os.path.join(SUPPORT, "changes.jsonl"), "a") as f:
        f.write(json.dumps({"time": time.strftime("%Y-%m-%d %H:%M:%S"), "what": what, "files": files}) + "\n")


def canon_album(a):
    a = re.sub(r"\s+", " ", a).strip()
    for x in STATE["albums"]:
        if x.lower() == a.lower():
            return x
    return a


CW = {1: 6, 6: 3, 3: 8, 8: 1, 2: 7, 7: 4, 4: 5, 5: 2}
CCW = {v: k for k, v in CW.items()}


def op_meta(ids, op, body):
    out, inverse = [], []
    if op == "brighten":
        value = body.get("value")
        if value == "auto":
            # measured before taking the lock: it reads each picture
            with LOCK:
                todo = [json.loads(json.dumps(INDEX[i])) for i in ids
                        if i in INDEX and os.path.splitext(INDEX[i]["name"])[1].lower() in BRIGHTEN_OK]
            with ThreadPoolExecutor(max_workers=4) as pool:
                auto = dict(zip((e["id"] for e in todo), pool.map(auto_exposure, todo)))
        else:
            try:
                value = float(value)
            except (TypeError, ValueError):
                raise ValueError('brighten needs a number of stops or "auto"')
            if not math.isfinite(value):
                raise ValueError('brighten needs a number of stops or "auto"')
            value = round(max(EXP_MIN, min(EXP_MAX, value)), 2)
    with LOCK:
        entries = [INDEX[i] for i in ids if i in INDEX]
        person = False
        answer = False
        removed_place = False
        if op == "reject":
            target = 0 if entries and all(e["rating"] == -1 for e in entries) else -1
        if op in ("addTag", "removeTag"):
            tag = canon_tag(body["tag"])
            if not tag:
                raise ValueError("empty tag")
            person = tag in people_names() or tag == FAMILY
            if person:
                inverse.append(photo_people_undo())
            # a tag the guesser learns or looks for: putting it on or taking it off by hand is an answer it learns from
            answer = tag in AUTOMATIC_TAGS or tag.lower() in learned_tags()
            if op == "addTag" or answer:
                inverse.append(sugg_state_undo())
        if op == "setPlace":
            place = location_name(body.get("place"))
            inverse.append(tag_state_undo())
            if place and place not in place_tags():
                add_place(place)
                save_state()
                GEN[0] += 1
            op, tag = ("addTag", place) if place else ("clearPlace", "")
        others = place_tags() - {tag} if op in ("addTag", "clearPlace") else set()
        if op == "addTag" and tag not in others and tag not in place_tags():
            others = set()     # not a place: leave places alone
        if op in ("addAlbum", "removeAlbum"):
            album = canon_album(body["album"])
            if not album:
                raise ValueError("empty album name")
            if op == "addAlbum" and album not in STATE["albums"]:
                inverse.append(("albums", list(STATE["albums"])))
                STATE["albums"].append(album)
                save_state()
            family = album_family(album)
        for e in entries:
            before = snap(e)
            ext = os.path.splitext(e["name"])[1].lower()
            if op == "rate":
                e["rating"] = max(-1, min(MAX_RATING, int(body["value"])))
            elif op == "reject":
                e["rating"] = target
            elif op == "rotate":
                if ext in ORIENT_WRITABLE:
                    e["o"] = (CW if body["dir"] > 0 else CCW)[e["o"]]
            elif op in ("addTag", "clearPlace"):
                if others and any(t in others for t in e["tags"]):
                    e["tags"] = [t for t in e["tags"] if t not in others]
                    if STATE.get("importPlaces", {}).get(e["id"]) in others:
                        if not removed_place:
                            inverse.append(("state", {"importPlaces": dict(STATE["importPlaces"])}))
                            removed_place = True
                        STATE["importPlaces"].pop(e["id"])
                if op == "clearPlace":
                    pass
                elif tag not in e["tags"]:
                    e["tags"] = e["tags"] + [tag]
                dismissed = STATE["dismissed"].get(e["id"], []) if tag else []
                if answer:     # yes after all; and a guess you tag again yourself is now yours
                    dismissed[:] = [d for d in dismissed if d.lower() != tag.lower()]
                    auto = STATE["autoTagged"].get(tag.lower())
                    if auto and e["id"] in auto:
                        auto.remove(e["id"])
                sg = STATE["suggestions"].get(e["id"])
                if sg and tag and tag.lower() in sg:
                    sg.remove(tag.lower())
                    if not sg:
                        STATE["suggestions"].pop(e["id"])
                    save_state()
            elif op == "removeTag":
                e["tags"] = [t for t in e["tags"] if t != tag]
                if STATE.get("importPlaces", {}).get(e["id"]) == tag:
                    if not removed_place:
                        inverse.append(("state", {"importPlaces": dict(STATE["importPlaces"])}))
                        removed_place = True
                    STATE["importPlaces"].pop(e["id"])
                if answer and tag.lower() not in STATE["dismissed"].get(e["id"], []):
                    STATE["dismissed"].setdefault(e["id"], []).append(tag.lower())   # a no: never guessed back on
            elif op == "addAlbum":
                if album not in e["albums"]:
                    e["albums"] = e["albums"] + [album]
            elif op == "removeAlbum":
                # out of an album means out of the albums inside it too, or it would still show there
                e["albums"] = [a for a in e["albums"] if a not in family]
            elif op == "crop":
                if ext in XMP_WRITABLE and ext in PILLOW_OK:
                    c = body.get("crop")
                    if c:
                        c = [max(0.0, min(1.0, float(v))) for v in c]
                        if c[2] - c[0] < 0.01 or c[3] - c[1] < 0.01:
                            raise ValueError("crop is too small")
                        # the UI crops the uncropped image, so store relative to the full frame
                        e["crop"] = disp_to_raw(c, e["o"])
                    else:
                        e["crop"] = None
            elif op == "brighten":
                if ext in BRIGHTEN_OK:
                    e["exp"] = auto.get(e["id"], e.get("exp") or 0) if value == "auto" else value
            if op == "addTag" and tag:
                tidy_tags(e)    # a name makes "people" redundant, a bus line makes "transit" redundant; and the reverse adds nothing
            elif op == "removeTag" and person and tag in before["tags"] and not person_tags() & set(e["tags"]):
                # the last name came off: there's still someone there
                if PEOPLE not in e["tags"]:
                    e["tags"] = e["tags"] + [PEOPLE]
            if snap(e) != before:
                if person:
                    remember_photo_person(e["id"], tag)
                inverse.append(("meta", e["id"], before))
                out.append(e)
        if person and out:
            save_state()
            GEN[0] += 1
        if op in ("rate", "reject"):
            SEEN.update(e["id"] for e in entries)
            save_seen()
        if removed_place or answer:
            save_state()
        if body.get("op") == "setPlace":
            op = "setPlace"
        labels = {"rate": "rating", "reject": "reject", "rotate": "rotate", "addTag": "tag", "setPlace": "place",
                  "removeTag": "remove tag", "addAlbum": "add to album", "removeAlbum": "remove from album",
                  "crop": "crop", "brighten": "brighten"}
        push_undo(labels[op], inverse)
        if out and op in ("crop", "rotate", "brighten"):
            VISUAL_DIRTY.set()
        res = [client(e) for e in out]
    for e in out:
        enqueue_write(e["id"])
    return res


def update_paths_under(old_abs, new_abs):
    old_rel, new_rel = rel_of(old_abs), rel_of(new_abs)
    for e in INDEX.values():
        if e["rel"].startswith(old_rel + "/"):
            e["rel"] = new_rel + e["rel"][len(old_rel):]
            e["folder"] = os.path.dirname(e["rel"])
            refresh_sig(e)


def move_entry(e, dst):
    src = abs_of(e["rel"])
    os.rename(src, dst)
    e["rel"] = rel_of(dst)
    e["name"] = os.path.basename(dst)
    e["folder"] = os.path.dirname(e["rel"])
    refresh_sig(e)
    return src


def op_move(ids, folder):
    dest = safe_folder(folder)
    inverse = []
    with FSLOCK, LOCK:
        for i in ids:
            e = INDEX.get(i)
            if not e or os.path.dirname(abs_of(e["rel"])) == dest:
                continue
            src = move_entry(e, unique_path(dest, e["name"]))
            inverse.append(("move", i, src))
        push_undo("move", inverse)
        GEN[0] += 1
        persist_index()
    return len(inverse)


def op_rename_photo(i, name):
    name = clean_name(name)
    with FSLOCK, LOCK:
        e = INDEX[i]
        if os.path.splitext(name)[1] == "":
            name += os.path.splitext(e["name"])[1]
        if name == e["name"]:
            return
        dst = os.path.join(os.path.dirname(abs_of(e["rel"])), name)
        if os.path.exists(dst):
            raise ValueError("a file with that name is already there")
        src = move_entry(e, dst)
        push_undo("rename", [("move", i, src)])
        GEN[0] += 1


def op_trash(ids):
    with FSLOCK, LOCK:
        paths = [abs_of(INDEX[i]["rel"]) for i in ids if i in INDEX]
        move_to_trash(paths)
        for i in ids:
            INDEX.pop(i, None)
        GEN[0] += 1
        persist_index()
    return len(paths)


def op_folder(action, body):
    with FSLOCK, LOCK:
        if action == "create":
            parent = safe_folder(body.get("parent", ""))
            p = os.path.join(parent, clean_name(body["name"]))
            if os.path.exists(p):
                raise ValueError("that folder already exists")
            os.mkdir(p)
            push_undo("new folder", [("rmdir", p)])
            result = rel_of(p)
        elif action in ("rename", "move"):
            src = safe_folder(body["path"])
            if src == os.path.realpath(ROOT):
                raise ValueError("can't change the pics folder itself")
            if action == "rename":
                dst = os.path.join(os.path.dirname(src), clean_name(body["name"]))
            else:
                parent = safe_folder(body.get("parent", ""))
                if parent == src or parent.startswith(src + os.sep):
                    raise ValueError("can't put a folder inside itself")
                dst = os.path.join(parent, os.path.basename(src))
            if dst == src:
                return rel_of(src)
            if os.path.exists(dst):
                raise ValueError("a folder with that name is already there")
            os.rename(src, dst)
            update_paths_under(src, dst)
            push_undo("rename folder" if action == "rename" else "move folder", [("folder", dst, src)])
            result = rel_of(dst)
        elif action == "trash":
            p = safe_folder(body["path"])
            if p == os.path.realpath(ROOT):
                raise ValueError("can't trash the pics folder")
            r = rel_of(p)
            move_to_trash([p])
            for k in [k for k, e in INDEX.items() if e["rel"].startswith(r + "/")]:
                INDEX.pop(k)
            result = None
        GEN[0] += 1
        persist_index()
    scan()
    return result


def op_album(action, body):
    inverse = []
    with LOCK:
        inverse.append(album_state_undo())
        if action == "create":
            name = clean_name(body["name"])
            if canon_album(name) in STATE["albums"]:
                raise ValueError("that album already exists")
            STATE["albums"].append(name)
            parent = body.get("parent")
            if parent:
                if parent not in STATE["albums"]:
                    raise ValueError("no album called " + parent)
                STATE["albumParent"][name] = parent
        elif action == "parent":
            name = body["name"]
            if name not in STATE["albums"]:
                raise ValueError("no album called " + name)
            parent = (body.get("parent") or "").strip()
            if parent:
                parent = canon_album(clean_name(parent))
                if parent in album_family(name):
                    raise ValueError("can't put an album inside itself")
                if parent not in STATE["albums"]:
                    STATE["albums"].append(parent)
                STATE["albumParent"][name] = parent
            else:
                STATE["albumParent"].pop(name, None)
        elif action == "drafts":
            name = body["name"]
            if name not in STATE["albums"]:
                raise ValueError("no album called " + name)
            if body.get("on"):
                STATE["albumDrafts"].setdefault(name, "")
            else:
                STATE["albumDrafts"].pop(name, None)
        elif action == "use":
            name = body["name"]
            parent = STATE["albumParent"].get(name)
            if parent not in STATE["albumDrafts"] or STATE["albumDrafts"][parent] == name:
                raise ValueError(f"“{name}” isn't a draft")
            STATE["albumParent"][name] = posted_bin(parent)
            STATE["albumUsed"][name] = time.strftime("%Y-%m-%d")
            files = set_posted_tag(album_family(name), True, inverse)
            record_change(f"used the post “{name}”", sorted(files))
        elif action == "unuse":
            name = body["name"]
            b = STATE["albumParent"].get(name)
            parent = next((p for p, x in STATE["albumDrafts"].items() if x and x == b), None)
            if not parent:
                raise ValueError(f"“{name}” isn't a used post")
            STATE["albumParent"][name] = parent
            STATE["albumUsed"].pop(name, None)
            # photos also in another used post stay posted
            still = set()
            for u in STATE["albumUsed"]:
                if u != name and u in STATE["albums"]:
                    still.update(album_family(u))
            mine = [a for a in album_family(name) if a not in still]
            tag = canon_tag(POSTED)
            for e in INDEX.values():
                if set(e["albums"]) & set(mine) and not set(e["albums"]) & still and tag in e["tags"]:
                    inverse.append(("meta", e["id"], snap(e)))
                    e["tags"] = [t for t in e["tags"] if t != tag]
                    enqueue_write(e["id"])
        elif action == "screened":
            # these photos have been looked at for this album: off its list
            name = body["name"]
            if name not in STATE["albums"]:
                raise ValueError("no album called " + name)
            done = {photo_key(INDEX[i]["name"], INDEX[i]["date"]) for i in body.get("ids", []) if i in INDEX}
            live = {photo_key(e["name"], e["date"]) for e in INDEX.values()}
            STATE["albumScreen"][name] = [k for k in STATE["albumScreen"].get(name, []) if k not in done and k in live]
        elif action == "describe":
            name = body["name"]
            if name not in STATE["albums"]:
                raise ValueError("no album called " + name)
            text = (body.get("text") or "").strip()
            if text:
                STATE["albumDesc"][name] = text
            else:
                STATE["albumDesc"].pop(name, None)
        elif action in ("rename", "delete"):
            old = body["name"]
            new = canon_album(clean_name(body["new"])) if action == "rename" else None
            for e in INDEX.values():
                if old in e["albums"]:
                    inverse.append(("meta", e["id"], snap(e)))
                    a = [x for x in e["albums"] if x != old]
                    if new and new not in a:
                        a.append(new)
                    e["albums"] = a
                    enqueue_write(e["id"])
            lst = []
            for x in STATE["albums"]:
                x = new if x == old else x
                if x and x not in lst:
                    lst.append(x)
            STATE["albums"] = lst
            drop_album_links(old, new)
        elif action == "reorder":
            STATE["albums"] = [a for a in body["albums"] if a in STATE["albums"]]
        elif action == "totag":
            old = body["name"]
            if old not in STATE["albums"]:
                raise ValueError("no album called " + old)
            tag = canon_tag(clean_name(body.get("tag") or old))
            inverse.append(tag_state_undo())
            if tag not in STATE["knownTags"]:
                STATE["knownTags"].append(tag)
            files = []
            for e in INDEX.values():
                if old in e["albums"]:
                    inverse.append(("meta", e["id"], snap(e)))
                    e["albums"] = [x for x in e["albums"] if x != old]
                    if tag not in e["tags"]:
                        e["tags"] = e["tags"] + [tag]
                    files.append(e["rel"])
                    enqueue_write(e["id"])
            STATE["albums"] = [a for a in STATE["albums"] if a != old]
            drop_album_links(old)
            record_change(f"album “{old}” turned into tag “{tag}”", sorted(files))
            log("album to tag", old, tag, len(files))
        fix_album_links()
        push_undo({"create": "new album", "rename": "rename album", "delete": "delete album",
                   "reorder": "reorder albums", "totag": "album to tag", "parent": "put album inside",
                   "describe": "album description", "drafts": "drafts album", "use": "use post",
                   "unuse": "back to drafts", "screened": "screened"}[action], inverse)
        save_state()
        GEN[0] += 1


def set_tag_category(old, want):
    """With LOCK held: move a tag to one category (or none)."""
    want = re.sub(r"\s+", " ", want or "").strip()
    if want.lower() != "places" and STATE.get("currentLocation") == old:
        STATE["currentLocation"] = ""
    cats = STATE["tagCategories"]
    for c in cats:
        c["tags"] = [t for t in c["tags"] if t != old]
    if want:
        c = next((c for c in cats if c["name"].lower() == want.lower()), None)
        if not c:
            c = {"name": want, "tags": []}
            cats.append(c)
        c["tags"].append(old)


def op_tag(action, body):
    inverse = []
    with LOCK:
        if action == "create":
            # an empty place or tag, so there's somewhere to drag things into
            kind = body.get("kind") or "tag"
            parent = body.get("group") or ""
            if kind == "place":
                name = location_name(body.get("name"))
                if not name:
                    raise ValueError("that name won't work")
            else:
                name = canon_tag(clean_name(body.get("name")))
            if parent and name.lower() == parent.lower():
                raise ValueError("a tag can't go inside itself")
            inverse.append(tag_state_undo())
            if kind == "place":
                add_place(name)
            else:
                if name not in STATE["knownTags"]:
                    STATE["knownTags"].append(name)
                cat = next((c["name"] for c in STATE["tagCategories"] if parent in c["tags"]), "") if parent else body.get("category", "")
                if cat and cat != "Places" and not any(name in c["tags"] for c in STATE["tagCategories"]):
                    set_tag_category(name, cat)
            if parent:
                for g in list(STATE["tagGroups"]):
                    STATE["tagGroups"][g] = [m for m in STATE["tagGroups"][g] if m != name]
                STATE["tagGroups"].setdefault(parent, []).append(name)
            save_state()
            push_undo("new place" if kind == "place" else "new tag", inverse)
            GEN[0] += 1
            return
        old = body["name"]
        if action == "category":
            inverse.append(tag_state_undo())
            set_tag_category(old, body.get("category"))
            save_state()
            push_undo("tag category", inverse)
            GEN[0] += 1
            return
        if action == "group":
            groups = STATE["tagGroups"]
            want = re.sub(r"\s+", " ", body.get("group") or "").strip()
            if want:
                want = canon_tag(want)
                if want.lower() == old.lower():
                    raise ValueError("a tag can't go inside itself")
                # groups can sit inside groups (Brooklyn inside New York inside USA), but never inside themselves
                below, todo = set(), [old]
                while todo:
                    for m in groups.get(todo.pop(), []):
                        if m not in below:
                            below.add(m)
                            todo.append(m)
                if want in below:
                    raise ValueError(f"“{want}” is inside “{old}”, so “{old}” can't go inside it")
            inverse.append(tag_state_undo())
            for g in list(groups):
                groups[g] = [m for m in groups[g] if m != old]
                if not groups[g] and g != FAMILY and g != want:
                    groups.pop(g)
            if want:
                groups.setdefault(want, []).append(old)
                if want not in STATE["knownTags"]:
                    STATE["knownTags"].append(want)
                # a place inside a new name makes that name a place too (Brooklyn inside New York)
                if old in place_tags() and not any(want in c["tags"] for c in STATE["tagCategories"]):
                    add_place(want)
            if "category" in body and old not in place_tags():
                set_tag_category(old, body["category"])
            save_state()
            push_undo("put tag inside", inverse)
            GEN[0] += 1
            return
        if action == "describe":
            inverse.append(tag_state_undo())
            text = (body.get("text") or "").strip()
            if text:
                STATE["tagDesc"][old] = text
            else:
                STATE["tagDesc"].pop(old, None)
            save_state()
            push_undo("tag description", inverse)
            GEN[0] += 1
            return
        new = canon_tag(clean_name(body["new"])) if action == "rename" else None
        if new == old:
            return
        inverse.append(tag_state_undo())
        if STATE.get("currentLocation") == old:
            STATE["currentLocation"] = location_name(new)
        for i, place in list(STATE.get("importPlaces", {}).items()):
            if place == old:
                if new:
                    STATE["importPlaces"][i] = new
                else:
                    STATE["importPlaces"].pop(i)
        for names in STATE.get("photoPeople", {}).values():
            if old in names:
                names.remove(old)
                if new and new not in names:
                    names.append(new)
        d = STATE["tagDesc"].pop(old, None)
        if d and new:
            STATE["tagDesc"].setdefault(new, d)
        seen_new = False
        for c in STATE["tagCategories"]:
            ts = []
            for t in c["tags"]:
                t = new if t == old else t
                if t and t == new:
                    if seen_new:
                        continue
                    seen_new = True
                if t:
                    ts.append(t)
            c["tags"] = ts
        known = []
        for x in STATE["knownTags"]:
            x = new if x == old else x
            if x and x not in known:
                known.append(x)
        STATE["knownTags"] = known
        groups = {}
        for g, members in STATE["tagGroups"].items():
            g = new if g == old else g
            if not g:
                continue
            ms = []
            for m in members:
                m = new if m == old else m
                if m and m != g and m not in ms:
                    ms.append(m)
            groups[g] = ms
        STATE["tagGroups"] = groups
        save_state()
        for e in INDEX.values():
            if old in e["tags"]:
                inverse.append(("meta", e["id"], snap(e)))
                t = [x for x in e["tags"] if x != old]
                if new and new not in t:
                    t.append(new)
                e["tags"] = t
                enqueue_write(e["id"])
        push_undo("rename tag" if new else "delete tag", inverse)
        GEN[0] += 1


def op_undo():
    with FSLOCK, LOCK:
        if not UNDO:
            return None
        label, inverse = UNDO.pop()
        for item in reversed(inverse):
            try:
                kind = item[0]
                if kind == "meta":
                    e = INDEX.get(item[1])
                    if e:
                        if any(e.get(k) != item[2].get(k) for k in ("o", "crop")) or \
                                (e.get("exp") or 0) != (item[2].get("exp") or 0):
                            VISUAL_DIRTY.set()
                        e.update(json.loads(json.dumps(item[2])))
                        enqueue_write(e["id"])
                elif kind == "move":
                    e = INDEX.get(item[1])
                    src = item[2]
                    if e and abs_of(e["rel"]) != src:
                        os.makedirs(os.path.dirname(src), exist_ok=True)
                        dst = src if not os.path.exists(src) else unique_path(os.path.dirname(src), os.path.basename(src))
                        move_entry(e, dst)
                elif kind == "folder":
                    cur, orig = item[1], item[2]
                    if os.path.isdir(cur) and not os.path.exists(orig):
                        os.rename(cur, orig)
                        update_paths_under(cur, orig)
                elif kind == "rmdir":
                    remove_empty_dir(item[1])
                elif kind == "albums":
                    STATE["albums"] = item[1]
                    save_state()
                elif kind == "state":
                    STATE.update(json.loads(json.dumps(item[1])))
                    save_state()
            except Exception:
                log("undo step failed", item, traceback.format_exc())
        GEN[0] += 1
        persist_index()
    scan()
    return label


# ---------------------------------------------------------------- scene suggestions
# macOS's own image recognition (Vision, on this Mac, no internet) suggests scene tags.
# Suggestions live in state.json until you keep them (then they're written into the files) or drop them.

SCENE_TAGS = ["trees", "water", "sky"]
CLASSIFY_SRC = os.path.join(APP_DIR, "tools", "classify.swift")
CLASSIFY_BIN = os.path.join(CACHE, "bin", "classify")


def classifier():
    """The compiled recognizer, built from tools/classify.swift the first time it's needed."""
    try:
        if os.path.exists(CLASSIFY_BIN) and os.path.getmtime(CLASSIFY_BIN) >= os.path.getmtime(CLASSIFY_SRC):
            return CLASSIFY_BIN
        os.makedirs(os.path.dirname(CLASSIFY_BIN), exist_ok=True)
        tmp = CLASSIFY_BIN + f".{threading.get_ident()}.tmp"
        subprocess.run(["/usr/bin/swiftc", "-O", CLASSIFY_SRC, "-o", tmp], check=True, capture_output=True, timeout=600)
        os.replace(tmp, CLASSIFY_BIN)
        return CLASSIFY_BIN
    except Exception:
        log("can't build the scene recognizer", traceback.format_exc())
        return None


def sky_fraction(path):
    """Share of the picture that looks like open sky: bright, smooth, blue or white-grey.
    None when the picture is too dark to judge."""
    im = Image.open(path).convert("RGB").resize((48, 36))
    px = im.load()
    w, h = im.size
    n = 0
    if sum(max(px[x, y]) for y in range(h) for x in range(w)) / (w * h * 255) < 0.1:
        return None
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y]
            hue, sat, val = colorsys.rgb_to_hsv(r / 255, g / 255, b / 255)
            if val <= 0.55 or not (sat < 0.22 or (0.5 < hue < 0.7 and sat < 0.75)):
                continue
            r2, g2, b2 = px[min(x + 1, w - 1), y]
            r3, g3, b3 = px[x, min(y + 1, h - 1)]
            if (abs(r - r2) + abs(g - g2) + abs(b - b2) + abs(r - r3) + abs(g - g3) + abs(b - b3)) / 6 < 10:
                n += 1
    return n / (w * h)


def scene_tags(labels, sky_share):
    def top(*names):
        return max([labels.get(k, 0) for k in names] or [0])
    out = []
    if top("tree", "foliage", "forest", "willow", "oak_tree") >= 0.3 or \
            (labels.get("outdoor", 0) >= 0.5 and top("plant", "foliage", "shrub") >= 0.25):
        out.append("trees")
    if top("water_body", "lake", "river", "ocean", "sea", "waterways", "beach", "wetland") >= 0.2:
        out.append("water")
    if top("sunset_sunrise") >= 0.4 or (labels.get("sky", 0) >= 0.8 and sky_share >= 0.3):
        out.append("sky")
    return out


# Other tags the recognizer gets right often enough to suggest (checked against your own tags, Dec 2026).
# Left out on purpose: dog, cat (it misses most), food (mostly the banana photos), car (every parked car).
def subject_tags(labels):
    def top(*names):
        return max([labels.get(k, 0) for k in names] or [0])
    out = []
    if top("people") >= 0.5:
        out.append("people")
    if top("graffiti") >= 0.3:
        out.append("graffiti")
    if top("billiards") >= 0.5:
        out.append("pool")
    if top("train", "train_real", "streetcar", "subway", "bus", "train_station", "tram") >= 0.5:
        out.append("transit")
    if top("night_sky") >= 0.5:
        out.append("night")
    return out


# ---- faces: who's in the picture, learned from the photos you've tagged with a person's name.
# OpenCV's small face models (YuNet finds faces, SFace compares them), run on this Mac.
MODELS = os.environ.get("LIGHTBOX_MODELS", os.path.join(HOME, "Library/Application Support/Lightbox/models"))
GENERIC_PEOPLE = {"people", "family"}   # People-category tags that aren't one person
PEOPLE = "people"
# "people" covers every photo with someone in it: the ones with names (or family) count without the tag,
# so the tag itself is only on photos where nobody's been recognized.


def person_tags():
    """Every People tag that says who's there: names and family. Call with LOCK held."""
    return {t for c in STATE["tagCategories"] if c["name"] == "People" for t in c["tags"]} - {PEOPLE}


def group_members():
    """{group tag: every tag inside it, at any depth}, with people holding every name. Call with LOCK held."""
    out = {}
    for g in STATE["tagGroups"]:
        seen, todo = set(), list(STATE["tagGroups"][g])
        while todo:
            t = todo.pop()
            if t not in seen and t != g:
                seen.add(t)
                todo += STATE["tagGroups"].get(t, [])
        out[g] = seen
    out[PEOPLE] = out.get(PEOPLE, set()) | person_tags()
    return out


def tidy_tags(e, groups=None):
    """A tag inside a group makes the group's own tag redundant: dad makes family (and people) go,
    a bus line makes transit go. Filtering by the group still finds the photo. Call with LOCK held."""
    groups = groups if groups is not None else group_members()
    tags = set(e["tags"])
    drop_suggested(e, groups)
    drop = {g for g, ms in groups.items() if g in tags and ms & tags}
    if drop:
        e["tags"] = [t for t in e["tags"] if t not in drop]
        return True
    return False


def drop_suggested(e, groups, save=True):
    """Suggestions a tag on the photo already covers: "people" once a name is on it, "transit" once a bus line is.
    Suggestions are made before you tag, so naming someone afterwards has to clear them. Call with LOCK held."""
    sg = STATE["suggestions"].get(e["id"])
    if not sg:
        return False
    tags = set(e["tags"])
    keep = [t for t in sg if not groups.get(t, set()) & tags]
    if len(keep) == len(sg):
        return False
    if keep:
        STATE["suggestions"][e["id"]] = keep
    else:
        STATE["suggestions"].pop(e["id"])
    if save:
        save_state()
        GEN[0] += 1
    return True
FACE_MATCH = 0.50                       # average likeness to a person's 3 closest reference faces (SFace cosine)
REF_AGREE = 0.40                        # a reference face must look like the person's other references this much
FACES = {}                              # photo id -> {"k": image key, "faces": [embedding, ...]}
FACELOCK = threading.Lock()
_FACE_MODELS = []


def face_models():
    if not _FACE_MODELS:
        try:
            import cv2
            import numpy
            det = cv2.FaceDetectorYN.create(os.path.join(MODELS, "face_detection_yunet_2023mar.onnx"), "", (320, 320), 0.8, 0.3, 5000)
            rec = cv2.FaceRecognizerSF.create(os.path.join(MODELS, "face_recognition_sface_2021dec.onnx"), "")
            _FACE_MODELS.append((cv2, numpy, det, rec))
        except Exception:
            log("face models unavailable", traceback.format_exc())
            _FACE_MODELS.append(None)
    return _FACE_MODELS[0]


def face_image(e):
    """The picture faces are found in (and cut from): the photo itself, at most 1600 pixels across."""
    cv2 = face_models()[0]
    ext = os.path.splitext(e["name"])[1].lower()
    path = abs_of(e["rel"]) if ext in (".jpg", ".jpeg", ".png") else cached_image(e, "preview")
    img = cv2.imread(path)
    if img is None:
        return None
    h, w = img.shape[:2]
    s = 1600 / max(h, w)
    return cv2.resize(img, (int(w * s), int(h * s))) if s < 1 else img


def face_embeddings(e):
    """Faces big enough to recognise, as unit vectors. None if faces can't be checked."""
    m = face_models()
    if not m or e["kind"] != "image":
        return None if not m else []
    key = thumb_key(e)
    c = FACES.get(e["id"])
    if c and c["k"] == key:
        return c["faces"]
    cv2, np, det, rec = m
    try:
        img = face_image(e)
        if img is None:
            return []
        h, w = img.shape[:2]
        det.setInputSize((w, h))
        _, found = det.detect(img)
        faces, boxes = [], []
        for f in (found if found is not None else []):
            if f[2] < 40 or f[3] < 40:
                continue
            v = rec.feature(rec.alignCrop(img, f))[0]
            faces.append([round(float(x), 5) for x in v / np.linalg.norm(v)])
            boxes.append([round(float(f[0]) / w, 4), round(float(f[1]) / h, 4), round(float(f[2]) / w, 4), round(float(f[3]) / h, 4)])
    except Exception:
        log("face check failed", e["rel"], traceback.format_exc())
        return []
    FACES[e["id"]] = {"k": key, "faces": faces, "boxes": boxes}
    return faces


def person_refs():
    """For each person (and FAMILY, for family without a name): faces known to be them. Call with FACELOCK held."""
    with LOCK:
        people = people_names()
        tagged = [json.loads(json.dumps(e)) for e in INDEX.values() if set(e["tags"]) & (set(people) | {FAMILY})]
    for e in tagged:
        face_embeddings(e)      # make sure their faces are known
    with LOCK:
        owners = face_owners()
    refs = {}
    for (i, k), who in owners.items():
        c = FACES.get(i)
        if who and (who in people or who == FAMILY) and c and k < len(c["faces"]):
            refs.setdefault(who, []).append((i, c["faces"][k]))
    # drop references that don't look like the rest (a series tagged "ana" where someone else's face shows);
    # family without names is several people, so its faces aren't expected to look alike
    for t, r in refs.items():
        if len(r) >= 4 and t != FAMILY:
            refs[t] = [(i, f) for i, f in r if likeness(f, [x for x in r if x[0] != i]) >= REF_AGREE]
    return {t: r for t, r in refs.items() if len(r) >= 3}


def likeness(face, refs):
    """Average similarity to the 3 closest reference faces."""
    sims = sorted((sum(a * b for a, b in zip(face, r)) for _, r in refs), reverse=True)[:3]
    return sum(sims) / len(sims) if sims else 0


# ---- the People screen: faces that look alike are grouped, you name a group once and its photos get the name.
# Family is a group tag: it covers its named members (dad, mum...) plus faces marked family without a name.
FACE_GROUP = 0.47       # faces join a group when they look this much like the group on average (checked on your faces, Dec 2026)
FAMILY = "family"
FACE_KEYS = ("faceNames", "faceNot", "suggestions", "dismissed", "tagCategories", "knownTags", "tagGroups")


def people_names():
    return [t for c in STATE["tagCategories"] if c["name"] == "People" for t in c["tags"] if t not in GENERIC_PEOPLE]


def photo_people_undo():
    return ("state", {"photoPeople": {i: list(ts) for i, ts in STATE.get("photoPeople", {}).items()}})


def remember_photo_person(i, name):
    """A decision about who's in the photo doesn't identify any particular face."""
    names = STATE.setdefault("photoPeople", {}).setdefault(i, [])
    if name not in names:
        names.append(name)


def family_members():
    return list(STATE["tagGroups"].get(FAMILY, []))


def named_faces():
    """{(photo id, face number): who} for faces you named on the People screen. Call with LOCK held.
    who is a name, FAMILY (family, no name) or "" (someone you don't know)."""
    out = {}
    for i, v in STATE.get("faceNames", {}).items():
        c = FACES.get(i)
        if c and c["k"] == v.get("k"):
            for k, n in v["n"].items():
                out[(i, int(k))] = n
    return out


def face_owners():
    """Every face whose person is known: named by you, or the only face on a photo tagged with one person
    (or tagged family and no one). Call with LOCK held."""
    people = set(people_names())
    out = {}
    for i, e in INDEX.items():
        c = FACES.get(i)
        if not c or len(c["faces"]) != 1:
            continue
        mine = [t for t in e["tags"] if t in people]
        # A turned-away person can be in the frame with a single visible bystander.
        excluded = set(STATE.get("photoPeople", {}).get(i, ())) | set(STATE["faceNot"].get(f"{i}/0", ()))
        if len(mine) == 1 and mine[0] not in excluded:
            out[(i, 0)] = mine[0]
        elif not mine and FAMILY in e["tags"] and FAMILY not in excluded:
            out[(i, 0)] = FAMILY
    out.update(named_faces())
    return out


def cluster(X):
    """Groups of rows of X (unit face vectors) that look alike: join the two most alike groups until none are alike enough."""
    np = _np()
    n = len(X)
    if not n:
        return []
    with np.errstate(all="ignore"):
        sim = X @ X.T
    np.fill_diagonal(sim, -9)
    size, members = np.ones(n), {j: [j] for j in range(n)}
    while len(members) > 1:
        a, b = np.unravel_index(np.argmax(sim), sim.shape)
        if sim[a, b] < FACE_GROUP:
            break
        na, nb = size[a], size[b]
        sim[a, :] = (sim[a, :] * na + sim[b, :] * nb) / (na + nb)
        sim[:, a] = sim[a, :]
        sim[a, a] = -9
        sim[b, :] = -9
        sim[:, b] = -9
        size[a] += nb
        members[a] += members.pop(b)
    return sorted(members.values(), key=len, reverse=True)


def people_screen():
    """What the People screen shows: named people with their faces, groups of faces nobody has named yet
    (each with a guess), and groups of faces marked family without a name."""
    np = _np()
    with FACELOCK:
        if not FACES:
            FACES.update(load_json(os.path.join(CACHE, "faces.json"), {}))
        refs = person_refs()
        with LOCK:
            owners = face_owners()
            not_ = json.loads(json.dumps(STATE["faceNot"]))
            people, fam = people_names(), set(family_members())
            photos = {p: 0 for p in people}
            for e in INDEX.values():
                for t in e["tags"]:
                    if t in photos:
                        photos[t] += 1
            alive = set(INDEX)
        new, famfaces, persons = [], [], {p: [] for p in people}
        for i, c in FACES.items():
            if i not in alive:
                continue
            for k in range(len(c["faces"])):
                who = owners.get((i, k))
                if who is None:
                    new.append((i, k))
                elif who == FAMILY:
                    famfaces.append((i, k))
                elif who in persons:
                    persons[who].append([i, k])
        vec = lambda items: np.array([FACES[i]["faces"][k] for i, k in items], dtype=np.float64).reshape(len(items), -1)
        Xn, Xf = vec(new), vec(famfaces)
    with np.errstate(all="ignore"):
        Xn /= np.linalg.norm(Xn, axis=1, keepdims=True)
        Xf /= np.linalg.norm(Xf, axis=1, keepdims=True)

    # how much each new face looks like each known person: average of its 3 closest references (not from its own photo)
    like = {}
    with np.errstate(all="ignore"), warnings.catch_warnings():
        warnings.simplefilter("ignore")
        for person, rs in refs.items() if new else ():
            m = Xn @ np.array([r for _, r in rs], dtype=np.float64).T
            m[np.array([i for i, _ in new])[:, None] == np.array([i for i, _ in rs])[None, :]] = -9
            top = -np.sort(-m, axis=1)[:, :3]
            like[person] = np.nanmean(np.where(top > -9, top, np.nan), axis=1)
            for j, (i, k) in enumerate(new):       # you said this face isn't them
                if person in not_.get(f"{i}/{k}", ()):
                    like[person][j] = np.nan

    def guess(js):
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            scores = {p: float(np.nanmean(v[js])) for p, v in like.items()}
        scores = {p: v for p, v in scores.items() if v == v}
        who = max(scores, key=scores.get) if scores else None
        return who if who and scores[who] >= FACE_MATCH else None

    groups, loose = [], {}
    for js in cluster(Xn):
        who = guess(js)
        if len(js) == 1:
            if who:
                loose.setdefault(who, []).extend(js)     # seen once, but looks like someone you know
            continue
        groups.append({"faces": [list(new[j]) for j in js], "guess": who})
    groups += [{"faces": [list(new[j]) for j in js], "guess": who} for who, js in loose.items()]
    groups.sort(key=lambda g: -len(g["faces"]))
    family, once = [], []
    for js in cluster(Xf):
        if len(js) == 1:
            once += js
        else:
            family.append({"faces": [list(famfaces[j]) for j in js]})
    if once:
        family.append({"faces": [list(famfaces[j]) for j in once], "mixed": True})
    return {
        "groups": groups,
        "family": family,
        "people": [{"name": p, "family": p in fam, "photos": photos[p], "faces": persons[p]} for p in people],
        "familyMembers": sorted(fam),
    }


WARMING = threading.Lock()


def warm_face_crops(screen):
    """Cut out the faces the People screen will show, list pictures first."""
    if not WARMING.acquire(blocking=False):
        return
    try:
        _warm_face_crops(screen)
    finally:
        WARMING.release()


def _warm_face_crops(screen):
    entries = screen["groups"] + screen["family"] + screen["people"]
    order = [f for g in entries for f in g["faces"][:1]] + [f for g in entries for f in g["faces"][1:]]
    for i, k in order:
        with LOCK:
            e = INDEX.get(i)
            e = json.loads(json.dumps(e)) if e else None
        if e:
            try:
                face_crop(e, k)
            except Exception:
                log("face crop failed", i, k, traceback.format_exc())
                return


def note_new_faces(mark_seen=False):
    """Count groups on the People screen with a face you haven't been shown yet (or mark them all as shown)."""
    try:
        screen = people_screen()
    except Exception:
        log("people screen failed", traceback.format_exc())
        return None
    groups = screen["groups"]
    keys = {f"{i}/{k}" for g in groups for i, k in g["faces"]}
    with LOCK:
        seen = set(STATE["facesSeen"] or [])
        if mark_seen:
            STATE["facesSeen"] = sorted(seen | keys)
            waiting = 0
        else:
            waiting = sum(1 for g in groups if any(f"{i}/{k}" not in seen for i, k in g["faces"]))
        if waiting != STATE.get("facesWaiting") or mark_seen:
            STATE["facesWaiting"] = waiting
            save_state()
            GEN[0] += 1
    return screen


def add_person(name):
    """Make sure a name is a People tag. Call with LOCK held."""
    if name not in STATE["knownTags"]:
        STATE["knownTags"].append(name)
    cat = next((c for c in STATE["tagCategories"] if c["name"] == "People"), None)
    if not cat:
        cat = {"name": "People", "tags": []}
        STATE["tagCategories"].append(cat)
    if name not in cat["tags"]:
        cat["tags"].append(name)


def set_family(name, on):
    """Put a person in the family group or take them out. Call with LOCK held."""
    add_person(FAMILY)
    ms = STATE["tagGroups"].setdefault(FAMILY, [])
    if on and name not in ms:
        ms.append(name)
    if not on and name in ms:
        ms.remove(name)


def op_name_faces(body):
    """These faces are this person: their photos get the name. With family and no name, the photos get the family tag.
    No name and not family means someone you don't know."""
    raw = (body.get("name") or "").strip()
    name = clean_name(raw) if raw else ""
    family = bool(body.get("family"))
    if name.lower() == FAMILY:
        name, family = "", True
    out = []
    with LOCK:
        if name:
            name = canon_tag(name)
            if name.lower() in GENERIC_PEOPLE or any(name in c["tags"] for c in STATE["tagCategories"] if c["name"] != "People"):
                raise ValueError(f"{name} is already a tag that isn't a person")
        inverse = [("state", {k: json.loads(json.dumps(STATE[k])) for k in FACE_KEYS})]
        if name:
            add_person(name)
            if family:
                set_family(name, True)
        elif family:
            add_person(FAMILY)
        who = name or (FAMILY if family else "")
        tag = name or (FAMILY if family else "")
        fam = set(family_members())
        for i, k in body["faces"]:
            e, c = INDEX.get(i), FACES.get(i)
            if not e or not c or not 0 <= int(k) < len(c["faces"]):
                continue
            fn = STATE["faceNames"].get(i)
            if not fn or fn.get("k") != c["k"]:
                fn = STATE["faceNames"][i] = {"k": c["k"], "n": {}}
            fn["n"][str(int(k))] = who
            ns = STATE["faceNot"].get(f"{i}/{int(k)}")
            if ns and who in ns:
                ns.remove(who)
            if not tag:
                continue
            if tag == FAMILY and (has_tag(e, FAMILY) or fam & set(e["tags"])):
                continue        # already counts as family
            before = snap(e)
            if not has_tag(e, tag):
                e["tags"] = e["tags"] + [tag]
            low = tag.lower()
            sg = STATE["suggestions"].get(i)
            if sg and low in [t.lower() for t in sg]:
                STATE["suggestions"][i] = [t for t in sg if t.lower() != low]
                if not STATE["suggestions"][i]:
                    STATE["suggestions"].pop(i)
            d = STATE["dismissed"].get(i)
            if d and low in d:
                d.remove(low)
                if not d:
                    STATE["dismissed"].pop(i)
            if snap(e) != before:
                inverse.append(("meta", i, before))
                out.append(i)
        for i, k in body.get("not", []) if who else []:     # unticked in this group: not this person
            ns = STATE["faceNot"].setdefault(f"{i}/{int(k)}", [])
            if who not in ns:
                ns.append(who)
        push_undo(f"name {name}" if name else "family" if family else "don't know them", inverse)
        save_state()
        GEN[0] += 1
    for i in out:
        enqueue_write(i)
    if out:
        record_change("named " + tag, [INDEX[i]["rel"] for i in out if i in INDEX])
    return len(out)


def op_family(body):
    """A named person joins or leaves the family."""
    with LOCK:
        name = body["name"]
        if name not in people_names():
            raise ValueError(f"{name} isn't a person")
        inverse = [("state", {k: json.loads(json.dumps(STATE[k])) for k in FACE_KEYS})]
        set_family(name, bool(body.get("on")))
        push_undo(f"put {name} in family" if body.get("on") else f"take {name} out of family", inverse)
        save_state()
        GEN[0] += 1


def op_not_family(body):
    """These faces aren't family (nor whoever they were guessed to be). Photos that were family only because of
    them lose the family tag."""
    guess = body.get("guess")
    out = []
    with LOCK:
        inverse = [("state", {k: json.loads(json.dumps(STATE[k])) for k in FACE_KEYS})]
        owners = face_owners()
        fam = set(family_members())
        faces = [(i, int(k)) for i, k in body["faces"]]
        was = {f for f in faces if owners.get(f) == FAMILY}
        for i, k in faces:
            fn = STATE["faceNames"].get(i)
            if fn and fn["n"].get(str(k)) == FAMILY:
                del fn["n"][str(k)]
            ns = STATE["faceNot"].setdefault(f"{i}/{k}", [])
            for t in (FAMILY, guess):
                if t and t not in ns:
                    ns.append(t)
        owners = face_owners()
        for i in {i for i, _ in was}:
            e, c = INDEX.get(i), FACES.get(i)
            if not e or not c or FAMILY not in e["tags"] or fam & set(e["tags"]):
                continue
            others = [owners.get((i, k)) for k in range(len(c["faces"])) if (i, k) not in was]
            if any(o is None or o == FAMILY or o in fam for o in others):
                continue        # someone else on it is (or may be) family
            inverse.append(("meta", i, snap(e)))
            e["tags"] = [t for t in e["tags"] if t != FAMILY]
            out.append(i)
        push_undo("not family", inverse)
        save_state()
        GEN[0] += 1
    for i in out:
        enqueue_write(i)
    if out:
        record_change("not family", [INDEX[i]["rel"] for i in out if i in INDEX])
    return len(out)


def face_crop(e, k):
    """A square picture of one face, for the People screen."""
    key = thumb_key(e)
    path = os.path.join(CACHE, "facecrops", f"{key}-{k}.jpg")
    if os.path.exists(path):
        return path
    c = FACES.get(e["id"])
    if not c or c["k"] != key or not 0 <= k < len(c.get("boxes", [])):
        return None
    cv2 = face_models()[0]
    img = face_image(e)
    if img is None:
        return None
    h, w = img.shape[:2]
    x, y, bw, bh = c["boxes"][k]
    cx, cy, r = (x + bw / 2) * w, (y + bh / 2) * h, max(bw * w, bh * h) * 0.8
    x0, y0, x1, y1 = int(max(0, cx - r)), int(max(0, cy - r)), int(min(w, cx + r)), int(min(h, cy + r))
    crop = img[y0:y1, x0:x1]
    side = max(crop.shape[:2])
    crop = cv2.resize(crop, (round(crop.shape[1] * 240 / side), round(crop.shape[0] * 240 / side)), interpolation=cv2.INTER_AREA)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + f".{threading.get_ident()}.tmp.jpg"
    cv2.imwrite(tmp, crop, [cv2.IMWRITE_JPEG_QUALITY, 85])
    os.replace(tmp, path)
    return path


# ---- look-alikes: a photo that looks very much like several you've tagged "trees" probably has trees too.
# Apple's labels miss a lot of them (a tree line across a lake, pines on rocks); its picture fingerprints don't.
PRINTS = {}                             # photo id -> {"k": image key, "fp": base64 fingerprint, "labels": Vision scores}
PRINTLOCK = threading.Lock()
LOOKALIKE = 0.75                        # average likeness to the 3 closest tagged photos (checked against your trees, Dec 2026)


# Search and Explore can use these words without writing tags or creating review tasks.
# Keep the recognizer's original scores in the cache so changing these words needs no reindex.
VISUAL_WORDS = set("""
    street sidewalk road crosswalk bridge stairs balcony tower castle church dome apartment
    skyscraper station train subway tram bus ferry car truck bicycle motorcycle boat airplane
    sky cloudy sun beach shore ocean lake river waterfall water forest mountain hill cliff rocks
    park trail flower grass snow people crowd dog cat horse bird squirrel food fruit banana wine
    drink restaurant kitchen tent backpack guitar music book painting graffiti camera sport
    """.split())
VISUAL_ALIASES = {
    "cityscape": ["skyline"], "building": ["building", "architecture"],
    "apartment": ["architecture"], "dome": ["architecture"], "castle": ["architecture"],
    "skyscraper": ["architecture", "skyline"], "church": ["architecture"],
    "train_station": ["train", "station", "transit"], "train": ["transit"],
    "track_rail": ["railroad", "tracks", "transit"], "subway": ["transit"],
    "tram": ["transit"], "streetcar": ["tram", "transit"], "bus": ["transit"],
    "bicycle": ["bike"], "sunset_sunrise": ["sunset", "sunrise"], "night_sky": ["night"],
    "tree": ["trees"], "palm_tree": ["palm", "trees"], "foliage": ["trees"],
    "ocean": ["sea"], "billiards": ["billiards", "pool"],
}


def visual_terms(labels):
    terms = set()
    for name, score in labels.items():
        if score < 0.25:
            continue
        if name in VISUAL_WORDS:
            terms.add(name)
        terms.update(VISUAL_ALIASES.get(name, ()))
    if ("station" not in terms and {"street", "sidewalk", "crosswalk"} & terms and
            (labels.get("people", 0) >= 0.12 or {"bicycle", "car", "bus", "crowd"} & terms)):
        terms.add("street life")
    return sorted(terms)


VISUAL_DIRTY = threading.Event()
VISUAL_ACTIVE = False


def visual_pending():
    return VISUAL_ACTIVE or VISUAL_DIRTY.is_set()


def visual_worker():
    """Fill gaps in the shared Vision cache without blocking imports or touching photo metadata."""
    global VISUAL_ACTIVE
    while VISUAL_DIRTY.wait():
        with LOCK:
            VISUAL_ACTIVE = True
            VISUAL_DIRTY.clear()
            missing = [e.copy() for e in INDEX.values() if e["kind"] == "image" and cached_labels(e) is None]
        try:
            if not missing:
                continue
            exe = classifier()
            if not exe:
                continue
            for start in range(0, len(missing), 50):
                # Release between batches so an interactive job can reuse what we've already indexed.
                with PRINTLOCK:
                    recognize(exe, missing[start:start + 50], visual_only=True)
            with PRINTLOCK:
                save_json(os.path.join(CACHE, "prints.json"), PRINTS)
        except Exception:
            log("visual search indexing failed", traceback.format_exc())
        finally:
            with LOCK:
                VISUAL_ACTIVE = False
                if missing:
                    GEN[0] += 1


def cached_labels(e):
    cached = PRINTS.get(e["id"], {})
    if cached.get("k") == thumb_key(e):
        return cached.get("labels")


def recognize(exe, entries, visual_only=False):
    """Run the recognizer on these photos' thumbnails: {id: (labels, sky share)}; remembers fingerprints."""
    paths, out = {}, {}
    for e in entries:
        try:
            labels = cached_labels(e)
            if labels is None:
                paths[cached_image(e, "thumb")] = e
            elif not visual_only:
                out[e["id"]] = (labels, sky_fraction(cached_image(e, "thumb")))
        except Exception:
            log("no thumbnail for", e["rel"])
    if not paths:
        return out
    res = subprocess.run([exe] + list(paths), capture_output=True, text=True, timeout=600, check=True)
    for line in res.stdout.splitlines():
        try:
            r = json.loads(line)
            e = paths[r["path"]]
            if "error" in r:
                log("scene recognition failed", e["rel"], r["error"])
                continue
            labels = r.get("labels", {})
            if r.get("fp"):
                PRINTS[e["id"]] = {"k": thumb_key(e), "fp": r["fp"], "labels": labels}
            if not visual_only:
                out[e["id"]] = (labels, sky_fraction(r["path"]))
        except Exception:
            log("scene recognition failed for a photo", line[:200])
    return out


def like_tagged(exe, entries, tag):
    """Ids of these photos (not yet tagged) that look like the photos already tagged with this tag."""
    try:
        import numpy as np
    except Exception:
        return []
    with LOCK:
        refs = [json.loads(json.dumps(e)) for e in INDEX.values()
                if tag in e["tags"] and e["kind"] == "image" and tag not in STATE["dismissed"].get(e["id"], [])]
    missing = [e for e in refs if PRINTS.get(e["id"], {}).get("k") != thumb_key(e)]
    for start in range(0, len(missing), 50):
        recognize(exe, missing[start:start + 50])

    def vec(e):
        p = PRINTS.get(e["id"])
        if not p or p["k"] != thumb_key(e):
            return None
        v = np.frombuffer(base64.b64decode(p["fp"]), dtype=np.float32)
        n = np.linalg.norm(v)
        return v / n if n else None

    ref_ids, ref_vs = [], []
    for e in refs:
        v = vec(e)
        if v is not None:
            ref_ids.append(e["id"])
            ref_vs.append(v)
    if len(ref_vs) < 5:
        return []
    R = np.stack(ref_vs)
    hits = []
    for e in entries:
        if tag in e["tags"]:
            continue
        v = vec(e)
        if v is None:
            continue
        with np.errstate(all="ignore"):     # numpy on macOS warns spuriously here
            sims = R @ v
        sims = np.sort(sims[[k for k, r in enumerate(ref_ids) if r != e["id"]]])[-3:]
        if sims.mean() >= LOOKALIKE:
            hits.append(e["id"])
    return hits


def suggest_scenes(ids, progress=None):
    """Look at these photos and store tag suggestions. Returns how many photos got some."""
    exe = classifier()
    if not exe:
        raise ValueError("The scene recognizer couldn't be set up on this Mac")
    with LOCK:
        entries = [json.loads(json.dumps(INDEX[i])) for i in ids if i in INDEX]
    found = {}
    with PRINTLOCK:
        if not PRINTS:
            PRINTS.update(load_json(os.path.join(CACHE, "prints.json"), {}))
        for start in range(0, len(entries), 50):
            chunk = entries[start:start + 50]
            for i, (labels, sf) in recognize(exe, chunk).items():
                found[i] = ([] if sf is None else scene_tags(labels, sf)) + subject_tags(labels)
            if progress:
                progress(start + len(chunk))
        if JOB["status"] == "running":
            JOB.update(message="Comparing with your tree photos…")
        if "trees" not in load_json(os.path.join(CACHE, "tagmodels.json"), {}):
            for i in like_tagged(exe, entries, "trees"):
                if "trees" not in found.setdefault(i, []):
                    found[i].append("trees")
        model_guess(entries, found)
        save_json(os.path.join(CACHE, "prints.json"), PRINTS)
    if face_models():
        if JOB["status"] == "running":
            JOB.update(message="Looking for faces…")
        with FACELOCK:
            if not FACES:
                FACES.update(load_json(os.path.join(CACHE, "faces.json"), {}))
            refs = person_refs()
            for e in entries:
                faces = face_embeddings(e) or []
                tags = found.setdefault(e["id"], [])
                if faces and "people" not in tags:
                    tags.append("people")
                with LOCK:
                    names = {t for c in STATE["tagCategories"] if c["name"] == "People" for t in c["tags"]} - GENERIC_PEOPLE
                    names.difference_update(STATE.get("photoPeople", {}).get(e["id"], ()))
                    named = len([t for t in INDEX[e["id"]]["tags"] if t in names]) if e["id"] in INDEX else 0
                if named >= len(faces):
                    continue    # every visible face already has a name
                for person, rs in refs.items():
                    others = [(rid, r) for rid, r in rs if rid != e["id"]]
                    best = max([likeness(f, others) for f in faces] or [0])
                    if best >= FACE_MATCH:
                        tags.append(person)
            save_json(os.path.join(CACHE, "faces.json"), FACES)
            log("faces: people learned", {t: len(r) for t, r in refs.items()})
        note_new_faces()
    n = 0
    with LOCK:
        for i, tags in found.items():
            e = INDEX.get(i)
            if not e:
                continue
            have = {t.lower() for t in e["tags"]}
            dropped = set(STATE["dismissed"].get(i, []))
            new = [t for t in dict.fromkeys(tags) if t.lower() not in have and t not in dropped]
            groups = group_members()
            new = [t for t in new if not groups.get(t, set()) & have]
            if new:
                STATE["suggestions"][i] = new
                n += 1
            else:
                STATE["suggestions"].pop(i, None)
        save_state()
        GEN[0] += 1
    log("scene suggestions", len(found), "looked at,", n, "with suggestions")
    return n


def suggest_job(ids):
    JOB.update(kind="suggest", status="running", done=0, total=len(ids), message="Looking at your photos…", result=None)
    try:
        n = suggest_scenes(ids, progress=lambda d: JOB.update(done=d))
        JOB.update(status="done", message=f"Suggested tags for {n} photos", result={"count": n})
    except Exception as ex:
        log("suggest failed", traceback.format_exc())
        JOB.update(status="error", message=str(ex))


def sugg_state_undo():
    return ("state", {"suggestions": json.loads(json.dumps(STATE["suggestions"])),
                      "dismissed": json.loads(json.dumps(STATE["dismissed"])),
                      "autoTagged": json.loads(json.dumps(STATE["autoTagged"]))})


def op_suggest(action, body):
    ids = [str(i) for i in body.get("ids", [])]
    with LOCK:
        if action == "skipNearby":
            # one name on several photos, or (from D) each photo with its own names
            pairs = body.get("pairs") or [[i, body["tag"]] for i in ids]
            names = set(people_names())
            if any(t not in names for _, t in pairs):
                raise ValueError("Unknown person")
            out = [(str(i), t) for i, t in pairs if str(i) in INDEX and t not in INDEX[str(i)]["tags"]]
            push_undo("dismiss nearby name", [photo_people_undo()])
            for i, t in out:
                remember_photo_person(i, t)
            save_state()
            GEN[0] += 1
            return len(out)
        inverse = [sugg_state_undo()]
        if action == "keep":
            out = []
            only = body.get("tags")     # keep just these (the rest stay suggested)
            for i in ids:
                e, sugg = INDEX.get(i), STATE["suggestions"].get(i)
                if not e or not sugg:
                    continue
                rest = [t for t in sugg if only and t not in only]
                sugg = [t for t in sugg if t not in rest]
                if rest:
                    STATE["suggestions"][i] = rest
                else:
                    STATE["suggestions"].pop(i)
                if not sugg:
                    continue
                inverse.append(("meta", i, snap(e)))
                e["tags"] = e["tags"] + [canon_tag(t) for t in sugg if t not in e["tags"]]
                # a kept member tag (trees) makes the umbrella tag (nature) on the photo redundant
                for g, ms in STATE["tagGroups"].items():
                    if g in e["tags"] and set(ms) & set(sugg):
                        e["tags"] = [t for t in e["tags"] if t != g]
                out.append(i)
            push_undo("keep suggested tags", inverse)
        elif action == "drop":
            only = [body["tag"]] if body.get("tag") else body.get("tags")
            out = []
            for i in ids:
                sugg = STATE["suggestions"].get(i)
                if not sugg:
                    continue
                gone = [t for t in sugg if not only or t in only]
                rest = [t for t in sugg if t not in gone]
                if rest:
                    STATE["suggestions"][i] = rest
                else:
                    STATE["suggestions"].pop(i)
                d = STATE["dismissed"].setdefault(i, [])
                d += [t for t in gone if t not in d]
                out.append(i)
            push_undo("drop suggestions", inverse)
        elif action == "add":
            # queue a tag as a suggestion (for example a name for a group of faces)
            tag = canon_tag(clean_name(body["tag"]))
            out = []
            for i in ids:
                e = INDEX.get(i)
                if not e or tag.lower() in (t.lower() for t in e["tags"]) or tag in STATE["dismissed"].get(i, []):
                    continue
                sg = STATE["suggestions"].setdefault(i, [])
                if tag not in sg:
                    sg.append(tag)
                    out.append(i)
            push_undo("suggest " + tag, inverse)
        else:
            raise KeyError(action)
        save_state()
        GEN[0] += 1
    if action == "keep":
        for i in out:
            enqueue_write(i)
    return len(out)


# ---------------------------------------------------------------- teaching the tag guesser
# You check a spread-out set of photos once per tag (every photo yes or no). From those complete answers it learns
# what each tag looks like from the picture fingerprints, measures how often it's right on your answers, then sorts
# the rest: sure -> tagged straight away, unsure -> shown to you in a grid, sure not -> left alone.
TEACH_SAMPLE = 150
TEACH_CATEGORIES = ("Scenes", "Subjects", "Series")
SURE_RIGHT = 0.95       # "sure" = right at least this often on the photos you checked
MISS_AT_MOST = 0.05     # "sure not" may hide at most this share of the photos that do have the tag
TAGMODELS = {}          # tag -> {"w": base64 weights, "sure": p, "maybe": p}
TEACH_KEYS = ("suggestions", "dismissed", "checked", "guesses", "autoTagged")
TEACH_TO_CHECK = 120    # unsure guesses waiting for you per tag, at most (likeliest first)
TEACH_LOOKALIKES = 60   # a tag with too few examples shows you this many look-alikes, to find more
LEARNLOCK = threading.Lock()


def teach_tags():
    # umbrella tags (nature) are learned through their members, unless photos carry them directly (transit)
    with LOCK:
        direct = {t for e in INDEX.values() for t in e["tags"]}
    groups = set(STATE["tagGroups"]) - direct
    out = [t for c in STATE["tagCategories"] if c["name"] in TEACH_CATEGORIES for t in c["tags"] if t not in groups]
    return list(dict.fromkeys(out + ["people"]))


def learned_tags():
    """The tags the guesser learns, in lower case."""
    return {t.lower() for t in teach_tags()}


def teach_state():
    sample = set(STATE.get("teachSample", []))
    return {
        "tags": teach_tags(),
        "sample": STATE.get("teachSample", []),
        "taught": [t for t, ids in STATE["checked"].items() if sample and sample <= set(ids)],
        "guesses": STATE["guesses"],
        # its own guesses you haven't looked at yet
        "auto": {t: [i for i in ids if i not in set(STATE["checked"].get(t, []))] for t, ids in STATE["autoTagged"].items()},
        "report": STATE.get("teachReport", {}),
    }


def teach_sample():
    """A spread-out set of photos: one picked at random from each stretch of the library."""
    with LOCK:
        if STATE.get("teachSample") and all(i in INDEX for i in STATE["teachSample"]):
            return STATE["teachSample"]
        ids = [e["id"] for e in sorted(INDEX.values(), key=lambda e: path_sort_key(e["rel"])) if e["kind"] == "image"]
        n = min(TEACH_SAMPLE, len(ids))
        rnd = __import__("random").Random()
        pick = [ids[int(k * len(ids) / n) + rnd.randrange(max(1, len(ids) // n))] for k in range(n)] if n else []
        STATE["teachSample"] = list(dict.fromkeys(pick))
        save_state()
        GEN[0] += 1
        return STATE["teachSample"]


def has_tag(e, tag, groups=None):
    """The photo has this tag, or a tag inside it: bart counts as transit, a name as people."""
    low = tag.lower()
    have = {t.lower() for t in e["tags"]}
    if low in have:
        return True
    if groups is None:
        with LOCK:
            groups = group_members()
    return any(m.lower() in have for m in groups.get(low, groups.get(tag, ())))


def op_check(body):
    """You checked these photos for one tag: yes ones get it, no ones don't (and are remembered as no)."""
    yes = {str(i) for i in body.get("yes", [])}
    no = {str(i) for i in body.get("no", [])} - yes
    out = []
    with LOCK:
        tag = canon_tag(clean_name(body["tag"]))
        low = tag.lower()
        inverse = [("state", {k: json.loads(json.dumps(STATE[k])) for k in TEACH_KEYS})]
        for i in yes | no:
            e = INDEX.get(i)
            if not e:
                continue
            before = snap(e)
            if i in yes and not has_tag(e, tag):
                e["tags"] = e["tags"] + [tag]
                for g, ms in STATE["tagGroups"].items():     # trees on the photo makes nature redundant
                    if low in ms and g in e["tags"]:
                        e["tags"] = [t for t in e["tags"] if t != g]
            if i in no:
                e["tags"] = [t for t in e["tags"] if t.lower() != low]
            sg = STATE["suggestions"].get(i)
            if sg and low in sg:
                sg.remove(low)
                if not sg:
                    STATE["suggestions"].pop(i)
            d = STATE["dismissed"].setdefault(i, [])
            if i in no and low not in d:
                d.append(low)
            if i in yes and low in d:
                d.remove(low)
            if not d:
                STATE["dismissed"].pop(i)
            STATE["guesses"].get(low, {}).pop(i, None)
            if i in no and i in STATE["autoTagged"].get(low, []):
                STATE["autoTagged"][low].remove(i)
            if snap(e) != before:
                inverse.append(("meta", i, before))
                out.append(i)
        ch = STATE["checked"].setdefault(low, [])
        have = set(ch)
        ch += [i for i in body.get("yes", []) + body.get("no", []) if str(i) not in have and str(i) in INDEX]
        push_undo("check " + tag, inverse)
        save_state()
        GEN[0] += 1
    for i in out:
        enqueue_write(i)
    return len(out)


def _np():
    import numpy as np
    return np


def fingerprints(entries):
    """{id: unit-length fingerprint (scaled)} for these photos; works out missing ones first."""
    np = _np()
    out = {}
    for e in entries:
        p = PRINTS.get(e["id"])
        if p and p["k"] == thumb_key(e):
            v = np.frombuffer(base64.b64decode(p["fp"]), dtype=np.float32).astype(np.float64)
            n = np.linalg.norm(v)
            if n:
                out[e["id"]] = v / n * np.sqrt(len(v))
    return out


def fit_tag(X, y, lam=10.0):
    """Logistic regression with both answers weighted equally, so rare tags still count."""
    np = _np()
    n, d = X.shape
    Xb = np.hstack([X, np.ones((n, 1))])
    w = np.zeros(d + 1)
    sw = np.where(y == 1, 0.5 / y.mean(), 0.5 / (1 - y.mean()))
    R = lam * np.eye(d + 1)
    R[-1, -1] = 0
    with np.errstate(all="ignore"):
        for _ in range(30):
            p = 1 / (1 + np.exp(-(Xb @ w)))
            g = Xb.T @ (sw * (p - y)) + R @ w
            H = (Xb * (sw * p * (1 - p))[:, None]).T @ Xb + R
            step = np.linalg.solve(H, g)
            w -= step
            if abs(step).max() < 1e-6:
                break
    return w


def score(w, X):
    np = _np()
    with np.errstate(all="ignore"):
        return 1 / (1 + np.exp(-(X @ w[:-1] + w[-1])))


def cutoffs(p, y):
    """sure: the lowest score above which it was right SURE_RIGHT of the time on your answers.
    maybe: the score below which only MISS_AT_MOST of your yes photos fall."""
    np = _np()
    order = np.argsort(-p)
    sure, tp = None, 0
    for n, k in enumerate(order, 1):
        tp += y[k]
        if n >= 3 and tp / n >= SURE_RIGHT:
            sure = float(p[k])
    sure = 1.01 if sure is None else sure
    pos = np.sort(p[y == 1])
    maybe = float(pos[int(MISS_AT_MOST * len(pos))]) if len(pos) else sure
    return sure, min(maybe, sure)


def learn_job():
    JOB.update(kind="learn", status="running", done=0, total=0, message="Looking at your photos…", result=None)
    try:
        res = learn(progress=True)
        JOB.update(status="done", message=res["message"], result=res)
    except Exception as ex:
        log("learning failed", traceback.format_exc())
        JOB.update(status="error", message=str(ex))


def learn(only=None, progress=False, after_check=None):
    """Learn each tag from your answers only: what you checked, tagged or took off yourself. Its own guesses
    don't count as answers, so a mistake can't teach it more mistakes. Then it sorts the photos you haven't
    answered: sure -> tagged, unsure -> waiting for you. Its earlier guesses get the same test again, and one
    it's no longer sure about comes off and waits for you too.
    only: just these tags (lower case). after_check: a tag you just checked; its undo step takes these changes too."""
    np = _np()
    exe = classifier()
    if not exe:
        raise ValueError("The picture recognizer couldn't be set up on this Mac")
    say = JOB.update if progress else (lambda **k: None)
    with LEARNLOCK:
        with LOCK:
            entries = [json.loads(json.dumps(e)) for e in INDEX.values() if e["kind"] == "image"]
            groups = group_members()
            tags = [t for t in teach_tags() if not only or t.lower() in only]
            answers = {}
            for tag in tags:
                low = tag.lower()
                # the groups it's inside: a no for transit is a no for bus too
                ups = {g.lower(): {m.lower() for m in ms} | {g.lower()} for g, ms in groups.items()
                       if g.lower() not in (low, PEOPLE) and low in {m.lower() for m in ms}}
                up_answered = {i for g in ups for i in STATE["checked"].get(g, [])} | \
                              {i for i, d in STATE["dismissed"].items() if any(g in d for g in ups)}
                answers[low] = (set(STATE["checked"].get(low, [])),
                                {i for i, d in STATE["dismissed"].items() if low in d},
                                set(STATE["autoTagged"].get(low, [])), ups, up_answered)
        with PRINTLOCK:
            if not PRINTS:
                PRINTS.update(load_json(os.path.join(CACHE, "prints.json"), {}))
            missing = [e for e in entries if PRINTS.get(e["id"], {}).get("k") != thumb_key(e)]
            say(total=len(missing))
            for start in range(0, len(missing), 50):
                recognize(exe, missing[start:start + 50])
                say(done=min(start + 50, len(missing)))
            if missing:
                save_json(os.path.join(CACHE, "prints.json"), PRINTS)
            fps = fingerprints(entries)
        if not TAGMODELS:
            TAGMODELS.update(load_json(os.path.join(CACHE, "tagmodels.json"), {}))
        faced = set()
        if any(t.lower() == PEOPLE for t in tags):     # a face it found is someone there, whatever the picture looks like
            faces = dict(FACES) or load_json(os.path.join(CACHE, "faces.json"), {})
            faced = {i for i, f in faces.items() if isinstance(f, dict) and f.get("faces")}
        ids = [e["id"] for e in entries if e["id"] in fps]
        byid = {e["id"]: e for e in entries}
        pos = {i: k for k, i in enumerate(ids)}
        X = np.stack([fps[i] for i in ids])
        say(message="Learning your tags…", done=0, total=len(tags))
        report, plan = {}, {}
        rng = np.random.default_rng(0)
        for n, tag in enumerate(tags):
            say(done=n)
            low = tag.lower()
            checked, dismissed, auto, ups, up_answered = answers[low]
            inside = {m.lower() for m in groups.get(low, ())}
            on = np.zeros(len(ids), bool)
            guessed = np.zeros(len(ids), bool)      # its own guess, not looked at by you: the tag alone, put there by it
            said_no = np.zeros(len(ids), bool)
            up_on = np.zeros(len(ids), bool)        # has a group it's inside (transit, for bus)
            up_no = np.zeros(len(ids), bool)        # you said it's not that group
            up_only = np.zeros(len(ids), bool)      # tagged just the group: transit, not yet bart or bus
            for k, i in enumerate(ids):
                have = {t.lower() for t in byid[i]["tags"]}
                on[k] = low in have or bool(inside & have)
                guessed[k] = i in auto and i not in checked and low in have and not inside & have
                up_on[k] = any(ms & have for ms in ups.values())
                up_no[k] = i in up_answered and not up_on[k]
                up_only[k] = any(g in have for g in ups)
                said_no[k] = i in checked or i in dismissed or up_no[k]
            y = np.where(on & ~guessed, 1.0, np.where(~on & said_no, 0.0, -1.0))
            lab = y >= 0
            ev = lab & np.array([i in checked for i in ids]) | (lab & up_no)
            npos, nneg, evpos = int((y == 1).sum()), int((y == 0).sum()), int((y[ev] == 1).sum())
            rest = np.flatnonzero(~lab)
            if npos < 5 or nneg < 10 or evpos < 3:
                # too few examples to trust: show you the photos most like the ones that have it, to find more
                look = {}
                if npos and nneg:
                    p = score(fit_tag(X[lab], y[lab]), X)
                    near = sorted((k for k in rest if not on[k]), key=lambda k: -p[k])[:TEACH_LOOKALIKES]
                    look = {ids[k]: round(float(p[k]), 3) for k in near}
                elif ups:       # a new tag inside a group, no examples yet: start with that group's photos (bus: transit)
                    look = {ids[k]: 0.3 for k in rest if up_only[k] and not on[k]}
                    look = dict(list(look.items())[:TEACH_TO_CHECK])
                report[low] = {"status": "few", "yes": npos, "checkedYes": evpos, "checked": int(ev.sum()), "unsure": len(look)}
                plan[low] = (tag, [], [], look, [])
                continue
            # how good is it? learn from 4/5 of your answers, test on the other 1/5, five times over
            li = np.flatnonzero(lab)
            folds = rng.integers(0, 5, len(li))
            pcv = np.zeros(len(ids))
            for f in range(5):
                tr, te = li[folds != f], li[folds == f]
                if len(te) and (y[tr] == 1).any() and (y[tr] == 0).any():
                    pcv[te] = score(fit_tag(X[tr], y[tr]), X[te])
            sure, maybe = cutoffs(pcv[ev], y[ev])
            pe, ye = pcv[ev], y[ev]
            w = fit_tag(X[li], y[li])
            p = score(w, X)
            add, off, unsure = [], [], {}
            for k in rest:
                i = ids[k]
                if guessed[k]:
                    if p[k] >= sure or (low == PEOPLE and i in faced):
                        continue                    # still sure: it stays
                    off.append(i)
                elif not on[k]:
                    if p[k] >= sure:
                        add.append(i)
                    elif p[k] >= maybe:
                        unsure[i] = round(float(p[k]), 3)
            # the ones it takes back always wait for you; then the likeliest unsure ones, up to a page or two
            room = max(0, TEACH_TO_CHECK - len(off))
            unsure = dict(sorted(unsure.items(), key=lambda kv: -kv[1])[:room])
            unsure.update({i: round(float(p[pos[i]]), 3) for i in off})
            report[low] = {
                "status": "ok", "checked": int(ev.sum()), "checkedYes": evpos, "yes": npos,
                "sureRight": round(float((ye[pe >= sure] == 1).mean()), 3) if (pe >= sure).any() else None,
                "foundSure": round(float((pe[ye == 1] >= sure).mean()), 3),
                "foundMaybe": round(float(((pe[ye == 1] >= maybe) & (pe[ye == 1] < sure)).mean()), 3),
                "missed": round(float((pe[ye == 1] < maybe).mean()), 3),
                "added": len(add), "off": len(off), "unsure": len(unsure),
            }
            plan[low] = (tag, add, off, unsure, [ids[k] for k in rest])
            TAGMODELS[low] = {"w": base64.b64encode(w.astype(np.float64).tobytes()).decode(), "sure": sure, "maybe": maybe}
        save_json(os.path.join(CACHE, "tagmodels.json"), TAGMODELS)
        added, taken, changed = {}, {}, set()
        with LOCK:
            inverse = [("state", {k: json.loads(json.dumps(STATE[k])) for k in TEACH_KEYS + ("teachReport",)})]
            for low, (tag, add, off, unsure, rest) in plan.items():
                tag = canon_tag(tag)
                for i in rest:     # this tag's old suggestions on photos you haven't answered give way to what it learned
                    sg = STATE["suggestions"].get(i)
                    if sg and low in sg:
                        sg.remove(low)
                        if not sg:
                            STATE["suggestions"].pop(i)
                now_checked = set(STATE["checked"].get(low, []))
                for i in add:
                    e = INDEX.get(i)
                    if not e or has_tag(e, tag, groups) or i in now_checked or low in STATE["dismissed"].get(i, []):
                        continue        # you answered it meanwhile
                    inverse.append(("meta", i, snap(e)))
                    e["tags"] = e["tags"] + [tag]
                    for g, ms in STATE["tagGroups"].items():
                        if low in ms and g in e["tags"]:
                            e["tags"] = [t for t in e["tags"] if t != g]
                    added.setdefault(i, []).append(low)
                    changed.add(i)
                gone = set()
                for i in off:
                    e = INDEX.get(i)
                    if not e or i in now_checked or i not in STATE["autoTagged"].get(low, []):
                        continue        # you answered it meanwhile
                    gone.add(i)
                    if any(t.lower() == low for t in e["tags"]):
                        inverse.append(("meta", i, snap(e)))
                        e["tags"] = [t for t in e["tags"] if t.lower() != low]
                        taken.setdefault(i, []).append(low)
                        changed.add(i)
                STATE["autoTagged"][low] = [i for i in dict.fromkeys(STATE["autoTagged"].get(low, []) + add) if i not in gone]
                STATE["guesses"][low] = {i: s for i, s in unsure.items() if i not in now_checked}
            STATE["teachReport"] = {**STATE.get("teachReport", {}), **report} if only else report
            top = UNDO[-1] if UNDO else None
            if after_check and top and top[0].lower() == "check " + after_check.lower():
                top[1].extend(inverse)      # one undo takes back your answers and what it guessed from them
            else:
                push_undo("tags it guessed", inverse)
            save_state()
            GEN[0] += 1
    for i in changed:
        enqueue_write(i)
    if added:
        record_change("tags guessed", added)
    if taken:
        record_change("guesses taken back", taken)
    nadd, noff = sum(map(len, added.values())), sum(map(len, taken.values()))
    nun = sum(len(u) for _, (_, _, _, u, _) in plan.items())
    msg = ", ".join(x for x in (f"tagged {nadd}" if nadd else "", f"took {noff} back" if noff else "",
                                f"{nun} to check" if nun else "") if x) or "nothing new"
    return {"message": msg[0].upper() + msg[1:], "added": nadd, "off": noff, "unsure": nun, "report": report}


def model_guess(entries, found):
    """For new photos: tags it has learned replace the rough guesses. Sure ones become suggestions, unsure ones go to the check grid."""
    if not TAGMODELS:
        TAGMODELS.update(load_json(os.path.join(CACHE, "tagmodels.json"), {}))
    if not TAGMODELS:
        return
    np = _np()
    fps = fingerprints(entries)
    active = {t.lower() for t in teach_tags()}
    for low, m in TAGMODELS.items():
        if low not in active:  # a deleted or renamed tag can still have a cached model
            continue
        w = np.frombuffer(base64.b64decode(m["w"]), dtype=np.float64)
        for e in entries:
            if e["id"] not in fps:
                continue
            tags = found.setdefault(e["id"], [])
            if low in tags:
                tags.remove(low)
            p = float(score(w, fps[e["id"]][None, :])[0])
            if p >= m["sure"]:
                tags.append(low)
            elif p >= m["maybe"] and not has_tag(e, low):
                with LOCK:
                    STATE["guesses"].setdefault(low, {})[e["id"]] = round(p, 3)


# ---------------------------------------------------------------- import

def place_tags():
    return set(next((c["tags"] for c in STATE["tagCategories"] if c["name"] == "Places"), []))


def add_place(place):
    """With LOCK held: make sure a place is listed under Places (and nowhere else)."""
    cats = STATE["tagCategories"]
    places = next((c for c in cats if c["name"] == "Places"), None)
    if not places:
        places = {"name": "Places", "tags": []}
        cats.insert(1, places)
    for c in cats:
        if c is not places and place in c["tags"]:
            c["tags"].remove(place)
    if place not in places["tags"]:
        places["tags"].append(place)
    if place not in STATE["knownTags"]:
        STATE["knownTags"].append(place)


def location_name(value):
    """Validate before copying files. A place must never double as a person's name."""
    if not (value or "").strip():
        return ""
    tag = canon_tag(clean_name(value))
    reserved = {"rejected", "people", "family", "posted", "retake", "mine", "bart"}
    places = place_tags()
    in_group = lambda t: any(t in ms for g, ms in STATE["tagGroups"].items() if g not in places)
    if (tag.lower() in reserved or tag in FINDER_COLORS or tag.startswith("★")
            or (tag in STATE["tagGroups"] and tag not in places) or in_group(tag)
            or any(tag in c["tags"] for c in STATE["tagCategories"] if c["name"] != "Places")):
        raise ValueError(f"“{tag}” already means something else. Use a different place name.")
    return tag


def apply_location(place, ids, *, remember=True, replace=False):
    """With LOCK held, change only locations assigned by Lightbox for this batch."""
    inverse = [tag_state_undo()]
    if place:
        add_place(place)
    others = place_tags() - {place}
    if remember:
        STATE["currentLocation"] = place
    assigned = STATE.setdefault("importPlaces", {})
    for i in ids:
        e = INDEX.get(i)
        if not e:
            continue
        tags = list(e["tags"])
        if replace:
            old = assigned.pop(i, None)
            if old and old in tags:
                tags.remove(old)
        if place and place not in tags:
            tags = [t for t in tags if t not in others]    # a photo is in one place
            tags.append(place)
            if replace:
                assigned[i] = place
            elif assigned.get(i) and assigned[i] != place:
                assigned.pop(i)
        if set(tags) != set(e["tags"]):
            inverse.append(("meta", i, snap(e)))
            e["tags"] = tags
            enqueue_write(i)
    if len(inverse) > 1 or inverse[0] != tag_state_undo():
        push_undo("location", inverse)
    save_state()
    GEN[0] += 1
    return {"count": len(inverse) - 1, "location": place}


def change_location(body):
    with LOCK:
        place = location_name(body.get("location"))
        scope = body.get("scope", "future")
        if scope == "future":
            return apply_location(place, [])
        if scope == "dates":
            ids = set(body.get("ids", ())) & INDEX.keys()
            if not ids or not place:
                raise ValueError("Choose a place and dates with photos.")
            return apply_location(place, ids, remember=False)
        batch = STATE.get("lastImport", [])
        if scope != "batch" or not batch or body.get("batch") != batch:
            raise ValueError("The last import changed. Reopen Current location.")
        start = body.get("from")
        if start and start not in batch:
            raise ValueError("That photo isn't in the last import.")
        return apply_location(place, batch[batch.index(start):] if start else batch, replace=True)


def import_sources():
    out = []
    try:
        for v in sorted(os.listdir("/Volumes")):
            p = os.path.join("/Volumes", v)
            if os.path.isdir(os.path.join(p, "DCIM")):
                out.append({"label": f"{v} (camera card)", "path": p})
    except OSError:
        pass
    return out


def choose_folder():
    r = subprocess.run(["osascript", "-e", 'POSIX path of (choose folder with prompt "Pick the folder of new photos")'],
                       capture_output=True, text=True, timeout=600)
    return r.stdout.strip() or None


def list_media(src):
    base = os.path.join(src, "DCIM") if os.path.isdir(os.path.join(src, "DCIM")) else src
    files = []
    for dirpath, dirnames, filenames in os.walk(base):
        dirnames[:] = [d for d in dirnames if not d.startswith(".")]
        for fn in filenames:
            if not fn.startswith(".") and kind_of(fn):
                files.append(os.path.join(dirpath, fn))
    return files


def import_scan(src, bring_back=False):
    src = os.path.expanduser(src.strip())
    if not os.path.isdir(src):
        raise ValueError("that folder doesn't exist")
    if os.path.realpath(src).startswith(os.path.realpath(ROOT)):
        raise ValueError("that folder is already inside pics")
    files = list_media(src)
    meta = exif_read(files)
    with LOCK:
        have = {photo_key(e["name"], e["date"]) for e in INDEX.values()}
        known = set(KNOWN)
    groups, skipped, deleted = {}, 0, 0
    for f in files:
        x = meta.get(f, {})
        date = parse_date(x.get("DateTimeOriginal")) or parse_date(x.get("CreateDate"))
        key = photo_key(os.path.basename(f), date)
        if key in have:
            skipped += 1
            continue
        if key in known:
            deleted += 1
            if not bring_back:
                continue
        if date:
            y, mo, d = int(date[:4]), int(date[5:7]), int(date[8:10])
        else:
            t = time.localtime(os.stat(f).st_mtime)
            y, mo, d = t.tm_year, t.tm_mon, t.tm_mday
        groups.setdefault((y, mo), []).append(f)
    out = []
    for (y, mo), fs in sorted(groups.items()):
        out.append({"key": f"{y}-{mo:02d}", "month": f"{MONTHS[mo - 1]} {y}", "folder": rel_of(month_folder(y, mo)),
                    "count": len(fs), "files": fs})
    return {"source": src, "groups": out, "skipped": skipped, "deleted": deleted, "broughtBack": bring_back,
            "total": len(files), "card": src.startswith("/Volumes/")}


def import_run(groups, mode, card=None, location=None):
    total = sum(len(g["files"]) for g in groups)
    JOB.update(kind="import", status="running", done=0, total=total, message="Importing…", result=None, card=card)
    first = None
    imported = set()
    try:
        for g in groups:
            dest = abs_of(g["folder"])
            os.makedirs(dest, exist_ok=True)
            first = first or rel_of(dest)
            for f in g["files"]:
                dst = unique_path(dest, os.path.basename(f))
                with FSLOCK:
                    if mode == "move":
                        shutil.move(f, dst)
                    else:
                        shutil.copy2(f, dst)
                    imported.add(rel_of(dst))
                JOB["done"] += 1
        scan()
        with LOCK:
            photos = [e for e in INDEX.values() if e["rel"] in imported]
            new = [e["id"] for e in sorted(photos, key=lambda e: (e["date"] or "9", path_sort_key(e["rel"])))]
            place = STATE.get("currentLocation", "") if location is None else location
            if new:
                STATE["lastImport"] = new
                STATE["importPlaces"] = {}
                apply_location(place, new, replace=True)
        try:
            JOB.update(message="Finding people and indexing photos…")
            suggest_scenes(new)
        except Exception:
            log("suggesting tags after import failed", traceback.format_exc())
        JOB.update(status="done", message=f"Imported {total} photo{'' if total == 1 else 's'}",
                   result={"folder": first, "count": total, "location": place})
    except Exception as ex:
        log("import failed", traceback.format_exc())
        JOB.update(status="error", message=str(ex))


# ---------------------------------------------------------------- camera card plugged in

CARD = {"seq": 0}


def card_import(src, seq):
    """A card was just plugged in: copy its new photos in, with Lightbox open showing it happen."""
    try:
        JOB.update(kind="import", status="running", done=0, total=0, message="Looking at the card…", result=None, card=seq)
        r = import_scan(src)
        n = sum(g["count"] for g in r["groups"])
        log(f"card {src}: {n} new, {r['skipped']} already in pics, {r['deleted']} deleted before")
        if not n:
            JOB.update(status="done", message="Nothing new on the card", result={"count": 0, **{k: r[k] for k in ("skipped", "deleted", "total")}})
            return
        import_run(r["groups"], "copy", card=seq)
    except Exception as ex:
        log("card import failed", traceback.format_exc())
        JOB.update(status="error", message=f"Couldn't import from the card: {ex}")


def show_lightbox(url):
    """Bring the Lightbox tab to the front at url (reusing an open tab), or open a new one."""
    for app in ("Brave Browser", "Google Chrome"):
        if not os.path.isdir(f"/Applications/{app}.app"):
            continue
        script = f'''
        if application "{app}" is running then
          tell application "{app}"
            repeat with w in windows
              set i to 0
              repeat with t in tabs of w
                set i to i + 1
                if URL of t starts with "http://localhost:{PORT}" then
                  set URL of t to "{url}"
                  set active tab index of w to i
                  set index of w to 1
                  activate
                  return "ok"
                end if
              end repeat
            end repeat
          end tell
        end if
        return "none"'''
        try:
            r = subprocess.run(["osascript", "-e", script], capture_output=True, text=True, timeout=15)
            if r.stdout.strip() == "ok":
                return
            if r.returncode:
                log("couldn't switch to the Lightbox tab", r.stderr.strip())
        except Exception:
            log("couldn't switch to the Lightbox tab", traceback.format_exc())
    subprocess.Popen(["open", url])


def card_watcher():
    """Notice a camera card (anything with a DCIM folder) being plugged in."""
    before = {s["path"] for s in import_sources()}   # cards already in when Lightbox starts don't count
    while True:
        time.sleep(2)
        try:
            now = {s["path"] for s in import_sources()}
            for src in sorted(now - before):
                for _ in range(300):                 # let whatever is running finish first
                    if JOB["status"] != "running":
                        break
                    time.sleep(1)
                CARD["seq"] += 1
                seq = CARD["seq"]
                JOB.update(kind="import", status="running", done=0, total=0, message="Looking at the card…", result=None, card=seq)
                threading.Thread(target=card_import, args=(src, seq), daemon=True).start()
                show_lightbox(f"http://localhost:{PORT}/?card={seq}")
            before = now
        except Exception:
            log("card watcher", traceback.format_exc())


# ---------------------------------------------------------------- one-time tidy-up

# Folders on the Desktop from an older layout, adopted into pics/ once you approve the plan. Empty here:
# the owner's own list was used once (December 2026) and isn't needed again.
COLLECTIONS = []        # album folders, e.g. "road trips": each becomes an album
LOOSE_MONTHS = []       # month folders outside pics/, e.g. "november 2026"
TAG_FIXES = {}          # old tag -> (new tags, rating), e.g. "dog orange": (["dog"], 1)
PLAN = {}


def migration_needed():
    return any(os.path.isdir(os.path.join(DESKTOP, c)) for c in COLLECTIONS + LOOSE_MONTHS)


def month_roots():
    roots = []
    if os.path.isdir(ROOT):
        for d in os.listdir(ROOT):
            if month_of(d) and os.path.isdir(os.path.join(ROOT, d)):
                roots.append(os.path.join(ROOT, d))
    for m in LOOSE_MONTHS:
        p = os.path.join(DESKTOP, m)
        if os.path.isdir(p):
            roots.append(p)
    return roots


def strip_copy(name):
    base, ext = os.path.splitext(name)
    return re.sub(r" copy( \d+)?$", "", base) + ext


def md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def nice(p):
    return os.path.relpath(p, DESKTOP)


def build_plan():
    JOB.update(kind="plan", status="running", done=0, total=0, message="Looking through your photos…", result=None)
    try:
        files = []  # (path, kind, album)
        for mr in month_roots():
            for dirpath, dirnames, filenames in os.walk(mr):
                dirnames[:] = [d for d in dirnames if not d.startswith(".")]
                parts = os.path.relpath(dirpath, mr).split(os.sep)
                kind, album = "home", None
                for p in parts:
                    if p.endswith("_best"):
                        kind = "best"
                    elif p.lower().startswith("collection "):
                        kind, album = "sub", p[len("collection "):]
                for fn in filenames:
                    if not fn.startswith(".") and kind_of(fn):
                        files.append((os.path.join(dirpath, fn), kind, album))
        if os.path.isdir(ROOT):
            for fn in os.listdir(ROOT):
                p = os.path.join(ROOT, fn)
                if os.path.isfile(p) and kind_of(fn):
                    files.append((p, "home", None))
        for c in COLLECTIONS:
            cp = os.path.join(DESKTOP, c)
            if os.path.isdir(cp):
                for dirpath, dirnames, filenames in os.walk(cp):
                    for fn in filenames:
                        if not fn.startswith(".") and kind_of(fn):
                            files.append((os.path.join(dirpath, fn), "collection", c))
        JOB["total"] = len(files)

        # group identical files: by size, then by content hash where sizes collide
        by_size = {}
        for f in files:
            by_size.setdefault(os.path.getsize(f[0]), []).append(f)
        groups = []
        for size, fs in by_size.items():
            if len(fs) == 1:
                groups.append(fs)
                JOB["done"] += 1
                continue
            by_hash = {}
            for f in fs:
                by_hash.setdefault(md5(f[0]), []).append(f)
                JOB["done"] += 1
            groups.extend(by_hash.values())

        meta = exif_read([f[0] for f in files])
        JOB["message"] = "Working out the plan…"

        # where Sony frame numbers live, so orphans can go back next to their neighbours
        ranges = {}
        for p, kind, _ in files:
            m = re.match(r"DSC0*(\d+)", os.path.basename(p), re.I)
            if kind == "home" and m and " copy" not in p:
                d = os.path.dirname(p)
                lo, hi = ranges.get(d, (10 ** 9, -1))
                n = int(m.group(1))
                ranges[d] = (min(lo, n), max(hi, n))
        roots_by_month = {os.path.basename(r).lower(): r for r in month_roots()}
        other = os.path.join(ROOT, "other")

        def place(path):
            m = re.match(r"DSC0*(\d+)", os.path.basename(path), re.I)
            if m:
                n = int(m.group(1))
                hits = sorted((hi - lo, d) for d, (lo, hi) in ranges.items() if lo <= n <= hi)
                if hits:
                    return hits[0][1]
            date = parse_date(meta.get(path, {}).get("DateTimeOriginal"))
            if date:
                y, mo, day = int(date[:4]), int(date[5:7]), int(date[8:10])
                r = roots_by_month.get(f"{MONTHS[mo - 1]} {y}")
                if r:
                    for sub in os.listdir(r):
                        mm = re.match(r"^(\d+)(?:-(\d*))?$", sub)
                        if mm and os.path.isdir(os.path.join(r, sub)):
                            a = int(mm.group(1))
                            b = int(mm.group(2)) if mm.group(2) else (a if mm.group(2) is None else 31)
                            if a <= day <= b:
                                return os.path.join(r, sub)
                    return r
            return other

        taken = {}
        for p, _, _ in files:
            taken.setdefault(os.path.dirname(p), set()).add(os.path.basename(p).lower())

        actions = []
        trash, moves, renames = [], [], []
        stars = dict.fromkeys(STAR_COLOR, 0)
        album_counts, tag_counts, fixes = {}, {}, {}
        for g in groups:
            g.sort(key=lambda f: (f[1] != "home", " copy" in os.path.basename(f[0]), len(f[0])))
            keeper = g[0]
            kp, kkind, _ = keeper
            if kkind == "home":
                dest = os.path.dirname(kp)
            elif kkind in ("best", "sub"):
                d = os.path.dirname(kp)
                while os.path.basename(d).endswith("_best") or os.path.basename(d).lower().startswith("collection "):
                    d = os.path.dirname(d)
                dest = d
            else:
                dest = place(kp)
            name = os.path.basename(kp)
            want = strip_copy(name)
            names = taken.setdefault(dest, set())
            if dest == os.path.dirname(kp):
                names.discard(name.lower())
            new_name = want if want.lower() not in names else name
            if new_name.lower() in names:
                new_name = os.path.basename(unique_path(dest, new_name))
            names.add(new_name.lower())
            target = os.path.join(dest, new_name)

            rating, tags, albums = 0, [], []
            had_finder = False
            for p, kind, album in g:
                ft = read_finder_tags(p)
                had_finder = had_finder or bool(ft)
                fixed = []
                for t in ft:
                    if t in TAG_FIXES:
                        newtags, r = TAG_FIXES[t]
                        fixed += newtags
                        rating = max(rating, r)
                        fixes[t] = ", ".join(newtags + (["★"] if r else []))
                    else:
                        fixed.append(t)
                r, t, a = parse_finder(fixed)
                rating = max(rating, r or 0)
                tags += t
                albums += a
                if kind == "best":
                    rating = max(rating, 3)
                if kind in ("collection", "sub") and album:
                    albums.append(album)
            tags = list(dict.fromkeys(tags))
            albums = list(dict.fromkeys(albums))
            if rating > 0:
                stars[rating] += 1
            for a in albums:
                album_counts[a] = album_counts.get(a, 0) + 1
            for t in tags:
                tag_counts[t] = tag_counts.get(t, 0) + 1
            for p, _, _ in g[1:]:
                trash.append({"path": p, "keep": target})
            if target != kp:
                (moves if dest != os.path.dirname(kp) else renames).append({"from": kp, "to": target})
            write = rating != 0 or tags or albums or had_finder
            actions.append({"keep": kp, "target": target, "trash": [p for p, _, _ in g[1:]],
                            "rating": rating, "tags": tags, "albums": albums, "write": bool(write)})

        empties = [os.path.join(DESKTOP, c) for c in COLLECTIONS if os.path.isdir(os.path.join(DESKTOP, c))]
        for mr in month_roots():
            for dirpath, dirnames, _ in os.walk(mr):
                for d in dirnames:
                    if d.endswith("_best") or d.lower().startswith("collection "):
                        empties.append(os.path.join(dirpath, d))
        untitled = os.path.join(DESKTOP, "untitled folder")

        shots = sorted(f for f in os.listdir(DESKTOP)
                       if re.match(r"^(Screenshot|Screen Recording) \d{4}-", f) and os.path.isfile(os.path.join(DESKTOP, f)))
        spotify = sorted(f for f in os.listdir(DESKTOP) if "Spotify Extended Streaming History" in f)

        PLAN.clear()
        PLAN.update(actions=actions, empties=empties, untitled=untitled, shots=shots, spotify=spotify)
        show = lambda lst: [{"from": nice(x["from"]), "to": nice(x["to"])} for x in lst]
        result = {
            "photos": len(groups),
            "months": [{"from": m, "to": "pics/" + m} for m in LOOSE_MONTHS if os.path.isdir(os.path.join(DESKTOP, m))],
            "trash": [{"path": nice(t["path"]), "keep": nice(t["keep"])} for t in trash],
            "moves": show(moves),
            "renames": show(renames),
            "stars": stars,
            "albums": sorted(({"name": k, "count": v} for k, v in album_counts.items()), key=lambda x: x["name"]),
            "tags": sorted(({"name": k, "count": v} for k, v in tag_counts.items()), key=lambda x: -x["count"]),
            "fixes": [{"from": k, "to": v} for k, v in fixes.items()],
            "empties": [nice(e) for e in empties] + (["untitled folder"] if os.path.isdir(untitled) else []),
            "shots": shots,
            "spotify": spotify,
        }
        JOB.update(status="done", message="", result=result)
    except Exception as ex:
        log("plan failed", traceback.format_exc())
        JOB.update(status="error", message=str(ex))


def apply_plan(clutter, screenshot_setting):
    acts = PLAN.get("actions")
    if not acts:
        raise ValueError("no plan yet")
    JOB.update(kind="apply", status="running", done=0, total=len(acts) + 3, message="Tidying up…", result=None)
    record = {"time": time.strftime("%Y-%m-%d %H:%M:%S"), "trashed": [], "moved": [], "written": [], "notes": []}
    try:
        with FSLOCK:
            all_trash = [p for a in acts for p in a["trash"]]
            move_to_trash(all_trash)
            record["trashed"] = all_trash
            JOB["done"] += 1
            for a in acts:
                p = a["keep"]
                if a["target"] != p:
                    os.makedirs(os.path.dirname(a["target"]), exist_ok=True)
                    if os.path.exists(a["target"]):
                        record["notes"].append(f"skipped move, target exists: {a['target']}")
                    else:
                        os.rename(p, a["target"])
                        record["moved"].append([p, a["target"]])
                        p = a["target"]
                if a["write"]:
                    write_meta_to_file(p, a["rating"], a["tags"], a["albums"])
                    record["written"].append({"path": p, "rating": a["rating"], "tags": a["tags"], "albums": a["albums"]})
                JOB["done"] += 1
            for d in PLAN["empties"] + [PLAN["untitled"]]:
                if os.path.isdir(d) and not remove_empty_dir(d):
                    record["notes"].append(f"left in place (not empty): {d}")
            for m in LOOSE_MONTHS:
                src, dst = os.path.join(DESKTOP, m), os.path.join(ROOT, m)
                if os.path.isdir(src):
                    if not os.path.exists(dst):
                        os.rename(src, dst)
                    else:
                        for dirpath, _, filenames in os.walk(src):
                            for fn in filenames:
                                if fn == ".DS_Store":
                                    continue
                                s = os.path.join(dirpath, fn)
                                t = os.path.join(dst, os.path.relpath(s, src))
                                os.makedirs(os.path.dirname(t), exist_ok=True)
                                os.rename(s, t if not os.path.exists(t) else unique_path(os.path.dirname(t), fn))
                        remove_empty_dir(src)
                    record["moved"].append([src, dst])
            JOB["done"] += 1
            if clutter:
                sd = os.path.join(DESKTOP, "screenshots")
                for f in PLAN["shots"]:
                    s = os.path.join(DESKTOP, f)
                    if os.path.exists(s):
                        os.makedirs(sd, exist_ok=True)
                        t = unique_path(sd, f)
                        os.rename(s, t)
                        record["moved"].append([s, t])
                spd = os.path.join(DESKTOP, "spotify histories")
                for f in PLAN["spotify"]:
                    s = os.path.join(DESKTOP, f)
                    if os.path.exists(s):
                        os.makedirs(spd, exist_ok=True)
                        t = unique_path(spd, f)
                        os.rename(s, t)
                        record["moved"].append([s, t])
                if screenshot_setting and not TESTING:
                    os.makedirs(sd, exist_ok=True)
                    subprocess.run(["defaults", "write", "com.apple.screencapture", "location", sd])
                    subprocess.run(["killall", "SystemUIServer"], capture_output=True)
            JOB["done"] += 1
        STATE["migrated"] = True
        save_state()
        save_json(os.path.join(SUPPORT, "tidy-up-record.json"), record)
        scan()
        JOB["done"] = JOB["total"]
        JOB.update(status="done", message="All tidied up", result={"notes": record["notes"]})
    except Exception as ex:
        log("apply failed", traceback.format_exc())
        save_json(os.path.join(SUPPORT, "tidy-up-record.json"), record)
        JOB.update(status="error", message=str(ex))
        scan()


# ---------------------------------------------------------------- off-site backup (tools/backup.py)

BACKUP_PY = os.path.join(APP_DIR, "tools", "backup.py")
_BACKUP = {"mtime": None, "data": None}


def backup_status():
    """What the status bar says about the off-site backup; None until it's set up."""
    p = os.path.join(SUPPORT, "backup.json")
    try:
        m = os.path.getmtime(p)
    except OSError:
        return None
    if _BACKUP["mtime"] != m:
        _BACKUP.update(mtime=m, data=load_json(p, {}))
    d = _BACKUP["data"] or {}
    if not d.get("configured"):
        return None
    return {k: d.get(k) for k in ("lastOk", "lastTry", "running", "startedAt", "error")}


def start_backup(allow_shrink=False):
    log("starting the off-site backup")
    subprocess.Popen([sys.executable, BACKUP_PY, "--now"] + (["--allow-shrink"] if allow_shrink else []),
                     stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)


def backup_loop():
    """Start the off-site backup once a day (tools/backup.py --due decides), when no photo has been edited for
    10 minutes and nothing is importing. It has to start from here: macOS doesn't let a background job read the
    Desktop, but whatever this server starts can."""
    time.sleep(90)
    while True:
        try:
            idle = (not PENDING and not WRITING and JOB.get("status") != "running"
                    and time.time() - LAST_EDIT[0] > 600)
            if idle and subprocess.run([sys.executable, BACKUP_PY, "--due"], timeout=60).returncode == 0:
                start_backup()
        except Exception:
            log("backup check failed", traceback.format_exc())
        time.sleep(300)


SNAPSHOT_SH = os.path.join(APP_DIR, "tools", "nightly-snapshot.sh")


def snapshot_loop():
    """Once a day, commit and push any code an agent left uncommitted (tools/nightly-snapshot.sh). Preferably at
    night, so it doesn't land in the middle of someone's work; any time once two days have passed (this laptop
    sleeps at night). Started from here for the same reason as the backup: a LaunchAgent can't read the Desktop.
    Off unless Application Support/Lightbox/snapshot.json exists (an empty {} turns it on): committing and pushing
    on its own would surprise anyone else running Lightbox from a copy of the code."""
    rec = os.path.join(SUPPORT, "snapshot.json")
    time.sleep(120)
    while True:
        if not (os.path.exists(rec) and os.path.exists(SNAPSHOT_SH)):
            time.sleep(1800)
            continue
        try:
            since = time.time() - (load_json(rec, {}).get("lastRun") or 0)
            if since > 20 * 3600 and (time.localtime().tm_hour < 7 or since > 44 * 3600):
                save_json(rec, {"lastRun": time.time()})
                with open(os.path.expanduser("~/Library/Logs/lightbox-snapshot.log"), "a") as out:
                    r = subprocess.run(["/bin/bash", SNAPSHOT_SH], stdin=subprocess.DEVNULL, stdout=out,
                                       stderr=subprocess.STDOUT, timeout=600)
                save_json(rec, {"lastRun": time.time(), "exit": r.returncode})
        except Exception:
            log("code snapshot failed", traceback.format_exc())
        time.sleep(1800)


def start_job(fn, *args):
    if JOB["status"] == "running":
        raise ValueError("something else is still running")
    JOB.update(status="running", done=0, total=0, message="Starting…", result=None, card=None)
    threading.Thread(target=fn, args=args, daemon=True).start()


# ---------------------------------------------------------------- http

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def host_ok(self):
        host = (self.headers.get("Host") or "").split(":")[0]
        return host in ("localhost", "127.0.0.1")

    def cross_site(self, path):
        """A page on some other website asking for something here: refused. Browsers say where a request
        comes from (Sec-Fetch-Site); tools like curl don't, and are let through as before. Two exceptions:
        following a link to Lightbox itself, and the icon the start page loads to see whether Lightbox runs."""
        if self.headers.get("Sec-Fetch-Site") != "cross-site":
            return False
        if self.headers.get("Sec-Fetch-Mode") == "navigate" and path in ("/", "/index.html"):
            return False
        return path != "/static/icon.svg"

    def send_json(self, obj, code=200):
        data = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def send_file(self, path, ctype, cache="no-cache"):
        try:
            size = os.path.getsize(path)
            f = open(path, "rb")
        except OSError:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(size))
        self.send_header("Cache-Control", cache)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        with f:
            shutil.copyfileobj(f, self.wfile)

    def do_GET(self):
        u = urlparse(self.path)
        if not self.host_ok() or self.cross_site(u.path):
            return self.send_error(403)
        q = parse_qs(u.query)
        parts = u.path.strip("/").split("/")
        try:
            if u.path in ("/", "/index.html"):
                return self.send_file(os.path.join(STATIC, "index.html"), "text/html; charset=utf-8")
            if parts[0] == "static" and len(parts) == 2 and not parts[1].startswith("."):
                ext = os.path.splitext(parts[1])[1]
                ctype = {".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml"}.get(ext, "application/octet-stream")
                return self.send_file(os.path.join(STATIC, parts[1]), ctype + "; charset=utf-8")
            if parts[0] in ("thumb", "preview", "full", "original") and len(parts) == 2:
                with LOCK:
                    e = INDEX.get(parts[1])
                    e = json.loads(json.dumps(e)) if e else None
                if not e:
                    return self.send_error(404)
                if parts[0] == "original":
                    ext = os.path.splitext(e["name"])[1].lower()
                    ctype = {".png": "image/png", ".gif": "image/gif", ".webp": "image/webp"}.get(ext, "image/jpeg")
                    return self.send_file(abs_of(e["rel"]), ctype)
                path = cached_image(e, parts[0])
                return self.send_file(path, "image/jpeg", "max-age=31536000, immutable")
            if parts[0] == "send" and len(parts) == 2:
                with LOCK:
                    e = INDEX.get(parts[1])
                    e = json.loads(json.dumps(e)) if e else None
                if not e:
                    return self.send_error(404)
                path = send_file_for(e)
                ext = os.path.splitext(path)[1].lower()
                ctype = {".mov": "video/quicktime", ".mp4": "video/mp4", ".m4v": "video/mp4"}.get(ext, "image/jpeg" if ext in (".jpg", ".jpeg") else "application/octet-stream")
                return self.send_file(path, ctype)
            if parts[0] == "face" and len(parts) == 3 and parts[2].isdigit():
                with LOCK:
                    e = INDEX.get(parts[1])
                    e = json.loads(json.dumps(e)) if e else None
                path = e and face_models() and face_crop(e, int(parts[2]))
                if not path:
                    return self.send_error(404)
                return self.send_file(path, "image/jpeg", "max-age=86400")
            if u.path == "/api/state":
                if q.get("gen") and q["gen"][0] == str(GEN[0]):
                    with LOCK:
                        return self.send_json({"unchanged": True, "pending": len(PENDING) + len(WRITING),
                                               "visualPending": visual_pending(), "backup": backup_status(),
                                               "canUndo": UNDO[-1][0] if UNDO else None})
                return self.send_json(full_state())
            if u.path == "/api/job":
                return self.send_json(JOB)
            if u.path == "/api/import/sources":
                return self.send_json(import_sources())
            if u.path == "/api/phone/qr.svg":
                svg = phone.qr_svg()
                if not svg:
                    return self.send_error(404)
                self.send_response(200)
                self.send_header("Content-Type", "image/svg+xml; charset=utf-8")
                self.send_header("Content-Length", str(len(svg)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(svg)
                return
        except Exception as ex:
            log("GET failed", self.path, traceback.format_exc())
            return self.send_json({"error": str(ex)}, 500)
        self.send_error(404)

    def do_POST(self):
        path = urlparse(self.path).path
        if not self.host_ok() or self.headers.get("X-Lightbox") != "1" or self.cross_site(path):
            return self.send_error(403)
        n = int(self.headers.get("Content-Length") or 0)
        body = json.loads(self.rfile.read(n) or b"{}") if n else {}
        try:
            r = self.route(path, body)
            return self.send_json(r if r is not None else {"ok": True})
        except (ValueError, KeyError) as ex:
            return self.send_json({"error": str(ex)}, 400)
        except Exception as ex:
            log("POST failed", path, traceback.format_exc())
            return self.send_json({"error": str(ex)}, 500)

    def route(self, path, b):
        if path == "/api/rescan":
            scan()
            return {"gen": GEN[0]}
        if path == "/api/meta":
            return {"photos": op_meta(b["ids"], b["op"], b)}
        if path == "/api/move":
            return {"moved": op_move(b["ids"], b["folder"])}
        if path == "/api/rename":
            op_rename_photo(b["id"], b["name"])
            return {}
        if path == "/api/trash":
            return {"trashed": op_trash(b["ids"])}
        if path.startswith("/api/folder/"):
            return {"path": op_folder(path.rsplit("/", 1)[1], b)}
        if path.startswith("/api/share/"):
            return share.route(path.rsplit("/", 1)[1], b)
        if path.startswith("/api/phone/"):
            return phone.route(path.rsplit("/", 1)[1], b)
        if path.startswith("/api/album/"):
            op_album(path.rsplit("/", 1)[1], b)
            return {}
        if path == "/api/suggest/run":
            folders = b.get("folders") or [""]
            with LOCK:
                ids = [e["id"] for e in INDEX.values()
                       if any(f == "" or e["folder"] == f or e["folder"].startswith(f + "/") for f in folders)]
            start_job(suggest_job, ids)
            return {"total": len(ids)}
        if path == "/api/faces/groups":
            if not face_models():
                raise ValueError("Face recognition isn't available on this Mac")
            screen = note_new_faces(mark_seen=True)
            if screen is None:
                raise ValueError("Couldn't group the faces")
            THUMBER.submit(warm_face_crops, screen)
            return screen
        if path == "/api/faces/name":
            return {"count": op_name_faces(b)}
        if path == "/api/faces/family":
            op_family(b)
            return {}
        if path == "/api/faces/notfamily":
            return {"count": op_not_family(b)}
        if path == "/api/teach/sample":
            return {"sample": teach_sample()}
        if path == "/api/teach/check":
            n = op_check(b)
            if not b.get("learn"):
                return {"count": n}
            low = clean_name(b["tag"]).lower()      # done with this tag's grid: learn it again right away
            if low not in learned_tags():
                return {"count": n}
            try:
                res = learn(only={low}, after_check=low)
            except Exception:
                log("learning after a check failed", traceback.format_exc())
                return {"count": n}
            return {"count": n, "learned": {k: res[k] for k in ("added", "off", "unsure")}, "report": res["report"].get(low)}
        if path == "/api/teach/learn":
            start_job(learn_job)
            return {}
        if path.startswith("/api/suggest/"):
            return {"count": op_suggest(path.rsplit("/", 1)[1], b)}
        if path.startswith("/api/tag/"):
            op_tag(path.rsplit("/", 1)[1], b)
            return {}
        if path == "/api/seen":
            with LOCK:
                ids = [i for i in b["ids"] if i in INDEX and i not in SEEN]
                SEEN.update(ids)
                if ids:
                    save_seen()
                return {"photos": [client(INDEX[i]) for i in ids]}
        if path == "/api/copy":
            return copy_photos(b["ids"])
        if path == "/api/undo":
            return {"undone": op_undo()}
        if path == "/api/backup/now":
            if TESTING:
                raise ValueError("Test mode never backs up")
            st = backup_status()
            if not st:
                raise ValueError("The Cloudflare backup isn't set up yet")
            if st.get("running"):
                return {"running": True}
            start_backup(allow_shrink=True)
            return {"started": True}
        if path == "/api/test/phone-pull" and TESTING and phone.fake_kv():
            ops, uploads, _ = phone.pull(delete_ops=True)
            return {"ops": ops, "uploads": uploads}
        if path in ("/api/reveal", "/api/open"):
            with LOCK:
                p = abs_of(INDEX[b["id"]]["rel"])
            subprocess.Popen(["open", "-R", p] if path == "/api/reveal" else ["open", p])
            return {}
        if path == "/api/import/choose":
            return {"path": choose_folder()}
        if path == "/api/import/location":
            return change_location(b)
        if path == "/api/import/scan":
            r = import_scan(b["path"], bool(b.get("bringBack")))
            PLAN["import"] = r
            return {**r, "groups": [{k: v for k, v in g.items() if k != "files"} for g in r["groups"]]}
        if path == "/api/import/run":
            r = PLAN.get("import")
            if not r:
                raise ValueError("scan first")
            chosen = []
            for g in r["groups"]:
                pick = next((x for x in b["groups"] if x["key"] == g["key"]), None)
                if pick and pick.get("include", True):
                    chosen.append(g)
            if not chosen:
                raise ValueError("Choose at least one month to import.")
            with LOCK:
                place = location_name(b.get("location", STATE.get("currentLocation", "")))
            start_job(import_run, chosen, "move" if b.get("mode") == "move" else "copy", None, place)
            return {}
        if path == "/api/tidy/plan":
            start_job(build_plan)
            return {}
        if path == "/api/tidy/apply":
            start_job(apply_plan, bool(b.get("clutter")), bool(b.get("screenshotSetting")))
            return {}
        if path == "/api/tidy/dismiss":
            STATE["migrated"] = True
            save_state()
            return {}
        raise KeyError("unknown endpoint " + path)


def tidy_tags_once():
    """Once: photos lose group tags they no longer need (people or family next to a name, transit next to bart)."""
    if STATE.get("groupsTidied") or not (STATE.get("migrated") or not migration_needed()):
        return
    with LOCK:
        groups = group_members()
        inverse, n = [], 0
        for e in INDEX.values():
            before = snap(e)
            if tidy_tags(e, groups):
                inverse.append(("meta", e["id"], before))
                enqueue_write(e["id"])
                n += 1
            sg = STATE["suggestions"].get(e["id"])
            if sg:
                sg[:] = [t for t in sg if not groups.get(t, set()) & set(e["tags"])]
                if not sg:
                    STATE["suggestions"].pop(e["id"])
        if inverse:
            push_undo("group tags next to their members", inverse)
        STATE["peopleTidied"] = STATE["groupsTidied"] = True
        save_state()
        GEN[0] += 1
    log("group tags taken off", n, "photos")


def drop_suggested_all():
    """Every start: clear suggestions that a name or tag added since already covers."""
    with LOCK:
        groups = group_members()
        n = sum(1 for e in INDEX.values() if drop_suggested(e, groups, save=False))
        if n:
            save_state()
            GEN[0] += 1
    if n:
        log("stale suggestions cleared on", n, "photos")


def main():
    share.app = sys.modules[__name__]
    share.load()
    phone.app = sys.modules[__name__]
    phone.share = share
    phone.load()
    STATE.update(load_json(os.path.join(SUPPORT, "state.json"), {}))
    STATE.setdefault("albums", [])
    STATE.setdefault("knownTags", [])
    STATE.setdefault("tagGroups", {})
    STATE.setdefault("tagCategories", [])
    for k in ("albumParent", "albumDesc", "tagDesc", "albumDrafts", "albumUsed", "albumScreen"):
        STATE.setdefault(k, {})
    STATE.setdefault("suggestions", {})
    STATE.setdefault("dismissed", {})
    for k in ("checked", "guesses", "autoTagged", "teachReport", "faceNames", "faceNot"):
        STATE.setdefault(k, {})
    if not STATE.get("categoriesSeeded"):
        if not STATE["tagCategories"]:
            STATE["tagCategories"] = json.loads(json.dumps(DEFAULT_CATEGORIES))
        STATE["categoriesSeeded"] = True
        save_state()
    if not STATE.get("scenesSeeded"):
        # scene tags: trees (was forest), water, sky
        kt = ["trees" if t == "forest" else t for t in STATE["knownTags"]]
        for t in SCENE_TAGS:
            if t not in kt:
                kt.append(t)
        STATE["knownTags"] = list(dict.fromkeys(kt))
        for g, ms in STATE["tagGroups"].items():
            STATE["tagGroups"][g] = list(dict.fromkeys("trees" if m == "forest" else m for m in ms))
        cats = STATE["tagCategories"]
        for c in cats:
            c["tags"] = [t for t in c["tags"] if t not in SCENE_TAGS]
        scenes = next((c for c in cats if c["name"] == "Scenes"), None)
        if not scenes:
            scenes = {"name": "Scenes", "tags": []}
            cats.insert(0, scenes)
        scenes["tags"] += [t for t in SCENE_TAGS if t not in scenes["tags"]]
        STATE["scenesSeeded"] = True
        save_state()
    if not STATE.get("tagsSeeded"):
        for t in DEFAULT_TAGS + EXPLORE_TAGS:
            if t.lower() not in (x.lower() for x in STATE["knownTags"]):
                STATE["knownTags"].append(t)
        for g, ms in DEFAULT_GROUPS.items():
            STATE["tagGroups"].setdefault(g, list(ms))
        STATE["tagsSeeded"] = True
        save_state()
    SEEN.update(str(i) for i in load_json(os.path.join(SUPPORT, "seen.json"), []))
    KNOWN.update(load_json(os.path.join(SUPPORT, "known-photos.json"), []))
    PRINTS.update(load_json(os.path.join(CACHE, "prints.json"), {}))
    for e in load_json(os.path.join(CACHE, "index.json"), []):
        if isinstance(e, dict) and "id" in e and "sig" in e:
            INDEX[e["id"]] = e
    os.makedirs(ROOT, exist_ok=True)
    if "facesSeen" not in STATE:        # faces you've already been through don't count as new
        STATE["facesSeen"], STATE["facesWaiting"] = [], 0
        threading.Thread(target=lambda: face_models() and note_new_faces(mark_seen=True), daemon=True).start()
    threading.Thread(target=writer_loop, daemon=True).start()
    if not TESTING:     # a test server never imports from a card, talks to the phone or backs up
        threading.Thread(target=card_watcher, daemon=True).start()
        threading.Thread(target=phone.sync_loop, daemon=True).start()
        threading.Thread(target=backup_loop, daemon=True).start()
        threading.Thread(target=snapshot_loop, daemon=True).start()
    scan()
    tidy_tags_once()
    drop_suggested_all()
    VISUAL_DIRTY.set()
    threading.Thread(target=visual_worker, daemon=True).start()
    prune_cache()
    srv = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    srv.daemon_threads = True
    log(f"listening on http://localhost:{PORT} for {ROOT}")
    print(f"Lightbox: http://localhost:{PORT}  ({ROOT})", flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
