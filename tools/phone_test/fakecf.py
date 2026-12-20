"""A stand-in for Cloudflare in front of the phone app: Access (sign-in by cookie, redirect to another origin
when missing) plus the worker's API (ops/pending/upload), serving the phone app files.

Usage: python fakecf.py <phone src dir> <port>
App:   http://127.0.0.1:<port>/p/TOK/
Login: http://localhost:<port>/login?redirect_url=...   (a different origin, like <team>.cloudflareaccess.com)
Control: GET /__ctl?mode=normal|html200   GET /__ops (json of received ops)
"""
import io
import json
import os
import sys
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from PIL import Image

SRC, PORT = sys.argv[1], int(sys.argv[2])
TOK = "TOK"
V = "test1"
STATE = {"ops": [], "uploads": {}, "mode": "normal", "hits": []}


def files():
    out = {}
    for name in ("index.html", "phone.css", "phone.js", "sw.js", "manifest.webmanifest"):
        txt = open(os.path.join(SRC, name), encoding="utf-8").read().replace("{{TOKEN}}", TOK).replace("{{V}}", V)
        out[name] = txt.encode()
    return out


FILES = files()
PHOTOS = []
IMGS = {}
for n in range(6):
    tk = f"tk{n}"
    buf = io.BytesIO()
    Image.new("RGB", (300, 200), (40 * n, 120, 200 - 30 * n)).save(buf, "JPEG")
    IMGS[tk] = buf.getvalue()
    PHOTOS.append({"id": str(1000 + n), "tk": tk, "name": f"P{n}.JPG", "folder": "2026/december", "month": "2026/december",
                   "kind": "image", "v": None, "date": f"2026-12-0{n + 1}T10:00:00", "day": f"2026-12-0{n + 1}",
                   "camera": "", "rating": 0, "tags": [], "albums": [], "crop": None, "u": False, "w": 300, "h": 200,
                   "fw": 300, "fh": 200, "seen": False, "canRotate": True, "canCrop": True})
LIB = json.dumps({"rev": "r1", "syncedAt": "", "photos": PHOTOS, "albums": [], "albumParent": {}, "knownTags": [],
                  "tagGroups": {}, "tagCategories": [], "people": [], "places": [], "currentLocation": "",
                  "topRating": "Hard as shit", "importedUids": {}}).encode()
ICON = io.BytesIO()
Image.new("RGB", (180, 180), (232, 163, 61)).save(ICON, "PNG")


class H(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *a):
        pass

    def send(self, code, body=b"", ctype="text/plain", headers=()):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-cache")
        for k, v in headers:
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def signed_in(self):
        return "CF_Authorization=ok" in (self.headers.get("Cookie") or "")

    def do_GET(self):
        self.route()

    def do_POST(self):
        self.route()

    def route(self):
        u = urllib.parse.urlparse(self.path)
        host = (self.headers.get("Host") or "").split(":")[0]
        q = urllib.parse.parse_qs(u.query)
        n = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(n) if n else b""
        if u.path == "/__ctl":
            STATE["mode"] = q.get("mode", ["normal"])[0]
            return self.send(200, b"ok")
        if u.path == "/__ops":
            return self.send(200, json.dumps({"ops": STATE["ops"], "hits": STATE["hits"][-40:]}).encode(), "application/json")
        if host == "localhost":       # the sign-in site
            if u.path == "/login":
                back = q.get("redirect_url", [""])[0]
                page = f'<!doctype html><title>Sign in</title><h1>Cloudflare Access</h1><a id="go" href="http://127.0.0.1:{PORT}/cdn-cgi/access/authorize?back={urllib.parse.quote(back)}">Sign in</a>'
                return self.send(200, page.encode(), "text/html")
            return self.send(404)
        if u.path == "/cdn-cgi/access/authorize":
            back = q.get("back", ["/p/TOK/"])[0]
            return self.send(302, headers=[("Location", back), ("Set-Cookie", "CF_Authorization=ok; Path=/; HttpOnly")])
        STATE["hits"].append(f"{self.command} {u.path}{'?' + u.query if u.query else ''} {'in' if self.signed_in() else 'OUT'}")
        if not self.signed_in():
            back = f"http://127.0.0.1:{PORT}{self.path}"
            return self.send(302, headers=[("Location", f"http://localhost:{PORT}/login?redirect_url={urllib.parse.quote(back)}")])
        pre = f"/p/{TOK}/"
        if not u.path.startswith(pre):
            return self.send(404)
        sub = u.path[len(pre):]
        if sub.startswith("api/") and STATE["mode"] == "html200":
            return self.send(200, b"<!doctype html><p>some page</p>", "text/html")
        if sub == "api/ops" and self.command == "POST":
            b = json.loads(body or b"{}")
            STATE["ops"].extend(b.get("ops", []))
            return self.send(200, json.dumps({"ok": True, "saved": len(b.get("ops", []))}).encode(), "application/json")
        if sub == "api/pending":
            return self.send(200, json.dumps({"ops": STATE["ops"], "uploads": []}).encode(), "application/json")
        if sub == "api/status":
            return self.send(200, b'{"ok":true}', "application/json")
        if sub in ("", "index.html"):
            return self.send(200, FILES["index.html"], "text/html; charset=utf-8")
        if sub in FILES:
            ctype = {"js": "text/javascript", "css": "text/css", "webmanifest": "application/manifest+json"}[sub.rsplit(".", 1)[1]]
            return self.send(200, FILES[sub], ctype)
        if sub == "library.json":
            return self.send(200, LIB, "application/json")
        if sub.endswith(".png"):
            return self.send(200, ICON.getvalue(), "image/png")
        for d in ("t/", "w/", "u/"):
            if sub.startswith(d):
                return self.send(200, IMGS.get(sub[2:-4], b""), "image/jpeg")
        return self.send(404)


ThreadingHTTPServer(("127.0.0.1", PORT), H).serve_forever()
