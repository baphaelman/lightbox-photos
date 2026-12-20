#!/usr/bin/env python3
"""A demo library of free stock photos (Unsplash, through Lorem Picsum), for screenshots and for trying Lightbox
without your own photos. Starts a separate test Lightbox on it; your own library is never read or touched.

    python3 tools/demo/make_demo.py [folder]     # default: /tmp/lightbox-demo; then open http://localhost:4800

The photos come with no camera data, so each gets a date here. Stars, tags, places and albums are added through
Lightbox itself, the way you would. Ctrl-C stops the demo Lightbox; delete the folder to throw the demo away.
"""
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request

APP = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
PORT = 4800
EXIFTOOL = shutil.which("exiftool") or "/opt/homebrew/bin/exiftool"

# Lorem Picsum ids, by month folder, with what Lightbox should know about them:
# (id, stars, tags, place, album)
PHOTOS = {
    "2026/december": [
        (10, 3, ["trees", "water"], "norway", "road trip"), (11, 2, ["trees", "water"], "norway", "road trip"),
        (13, 0, ["water"], "norway", None), (15, 4, ["water", "trees"], "norway", "road trip"),
        (17, 1, ["trees"], "norway", None), (28, 2, ["trees", "water"], "norway", None),
        (29, 3, ["mountains", "sky"], "norway", "road trip"), (37, 0, ["water", "sky"], None, None),
        (38, 2, ["sky"], None, None), (46, 3, ["mountains"], "iceland", "road trip"),
        (54, 4, ["sky", "mountains"], "iceland", "road trip"), (62, 2, ["trees"], "iceland", None),
        (66, 0, ["mountains", "sky"], "iceland", None), (70, 1, ["trees"], None, None),
        (77, 3, ["water"], None, None), (81, 0, ["trees"], None, None), (83, 2, ["trees", "night"], None, None),
        (93, 0, ["trees", "sky"], None, None), (110, 3, ["trees", "sky"], None, "road trip"),
        (116, 4, ["trees"], "tuscany", "road trip"), (128, 2, ["water", "mountains"], "tuscany", None),
        (132, 0, ["sky"], None, None),
    ],
    "2026/november": [
        (43, 4, ["night", "architecture", "skyline"], "new york", "night walks"),
        (57, 2, ["street life", "architecture"], "new york", None),
        (84, 3, ["night", "architecture"], "new york", "night walks"),
        (122, 3, ["night", "skyline", "water"], "london", "night walks"),
        (188, 1, ["architecture"], "london", None), (195, 2, ["night", "street life"], "london", "night walks"),
        (49, 4, ["architecture", "water"], "greece", None), (58, 1, ["architecture", "water"], None, None),
        (78, 0, ["architecture"], None, None), (133, 3, ["car"], "london", None), (183, 2, ["car"], None, None),
        (111, 1, ["car"], None, None), (134, 0, ["architecture"], None, None), (193, 2, ["architecture"], "london", None),
        (61, 0, ["architecture", "skyline"], None, None), (164, 3, ["water", "architecture"], None, None),
    ],
    "2026/october": [
        (30, 1, ["food"], None, None), (63, 3, ["food"], None, None), (75, 2, ["food"], "tuscany", None),
        (102, 2, ["food"], None, None), (175, 0, [], None, None), (40, 3, ["cat"], None, None),
        (169, 4, ["dog"], None, None), (200, 4, ["cow", "mountains"], "scotland", None),
        (166, 2, ["mountains"], "scotland", None), (186, 0, ["trees"], None, None), (190, 1, ["trees"], None, None),
        (197, 2, ["transit"], None, None), (204, 3, ["transit", "trees"], None, None), (206, 2, ["trees", "sky"], None, None),
        (182, 1, ["sky"], None, None), (191, 2, ["mountains", "sky"], "scotland", None),
    ],
}


def fetch_list():
    out = {}
    for page in (1, 2, 3):
        with urllib.request.urlopen(f"https://picsum.photos/v2/list?page={page}&limit=100", timeout=30) as r:
            for x in json.load(r):
                out[int(x["id"])] = x
    return out


def call(path, body=None):
    req = urllib.request.Request(f"http://localhost:{PORT}{path}", data=json.dumps(body or {}).encode(),
                                 headers={"X-Lightbox": "1", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=120) as r:
        return json.load(r)


def state():
    with urllib.request.urlopen(f"http://localhost:{PORT}/api/state", timeout=60) as r:
        return json.load(r)


def settle():
    for _ in range(240):
        st = state()
        if not st.get("pending") and not st.get("visualPending"):
            return st
        time.sleep(0.5)
    return state()


def main():
    root = os.path.abspath(sys.argv[1] if len(sys.argv) > 1 else "/tmp/lightbox-demo")
    pics = os.path.join(root, "Desktop", "pics")
    dirs = {n: os.path.join(root, n) for n in ("support", "cache", "trash")}
    info = fetch_list()
    credits = []
    n = 1000
    for folder, photos in PHOTOS.items():
        y, m = folder.split("/")
        month = ["january", "february", "march", "april", "may", "june", "july", "august", "september",
                 "october", "november", "december"].index(m) + 1
        os.makedirs(os.path.join(pics, folder), exist_ok=True)
        for k, (pid, *_rest) in enumerate(photos):
            n += 1
            dst = os.path.join(pics, folder, f"IMG_{n}.JPG")
            x = info[pid]
            credits.append(f"IMG_{n}.JPG: {x['author']}, {x['url']}")
            if not os.path.exists(dst):
                w = 2000
                h = round(w * x["height"] / x["width"])
                urllib.request.urlretrieve(f"https://picsum.photos/id/{pid}/{w}/{h}.jpg", dst)
                day = 1 + (k * 27) // len(photos)
                subprocess.run([EXIFTOOL, "-q", "-overwrite_original_in_place",
                                f"-DateTimeOriginal={y}:{month:02d}:{day:02d} {10 + k % 9:02d}:{(k * 7) % 60:02d}:00",
                                dst], check=True)
    for d in dirs.values():
        os.makedirs(d, exist_ok=True)
    with open(os.path.join(root, "CREDITS.txt"), "w") as f:
        f.write("Photos from Unsplash (unsplash.com/license), served by Lorem Picsum (picsum.photos).\n\n")
        f.write("\n".join(credits) + "\n")

    env = dict(os.environ, LIGHTBOX_DESKTOP=os.path.join(root, "Desktop"), LIGHTBOX_SUPPORT=dirs["support"],
               LIGHTBOX_CACHE=dirs["cache"], LIGHTBOX_TRASH_DIR=dirs["trash"], LIGHTBOX_PORT=str(PORT),
               PATH="/opt/homebrew/bin:/usr/bin:/bin")
    server = subprocess.Popen([sys.executable, os.path.join(APP, "server.py")], cwd=APP, env=env,
                              stdout=open(os.path.join(root, "server.log"), "ab"), stderr=subprocess.STDOUT)
    try:
        for _ in range(120):
            try:
                st = state()
                break
            except OSError:
                time.sleep(0.5)
        st = settle()
        if not st.get("knownTags") or "norway" not in st["knownTags"]:
            by_name = {p["name"]: p["id"] for p in st["photos"]}
            n = 1000
            places, albums = set(), set()
            for folder, photos in PHOTOS.items():
                for pid, stars, tags, place, album in photos:
                    n += 1
                    i = by_name.get(f"IMG_{n}.JPG")
                    if not i:
                        continue
                    if stars:
                        call("/api/meta", {"ids": [i], "op": "rate", "value": stars})
                    for t in tags:
                        call("/api/meta", {"ids": [i], "op": "addTag", "tag": t})
                    if place:
                        if place not in places:
                            call("/api/tag/create", {"name": place, "kind": "place"})
                            places.add(place)
                        call("/api/meta", {"ids": [i], "op": "addTag", "tag": place})
                    if album:
                        if album not in albums:
                            call("/api/album/create", {"name": album})
                            albums.add(album)
                        call("/api/meta", {"ids": [i], "op": "addAlbum", "album": album})
            settle()
        print(f"Demo Lightbox: http://localhost:{PORT}  (Ctrl-C stops it)", flush=True)
        server.wait()
    except KeyboardInterrupt:
        pass
    finally:
        server.terminate()


if __name__ == "__main__":
    main()
