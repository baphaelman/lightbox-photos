"""Phone app behind a (fake) Cloudflare sign-in: edits made while signed out are kept and sync after signing in.

Runs the phone app from a folder (a copy of phone/ you're changing, never phone/ itself, which goes live) behind
fakecf.py, a local stand-in for Cloudflare Access and the lightbox-phone worker, in WebKit (like the iPhone) and Brave.

    python3 -m venv /tmp/pw && /tmp/pw/bin/pip install playwright pillow && /tmp/pw/bin/playwright install webkit
    /tmp/pw/bin/python tools/phone_test/test_signin.py <copy of phone/> [webkit] [brave]
"""
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request

from playwright.sync_api import sync_playwright

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = sys.argv[1]
WHICH = sys.argv[2:] or ["webkit", "brave"]
FAILS = []


def check(ok, what):
    print(("  ok   " if ok else "  FAIL ") + what)
    if not ok:
        FAILS.append(what)


def port():
    s = socket.socket(); s.bind(("127.0.0.1", 0)); p = s.getsockname()[1]; s.close(); return p


def get(url):
    return json.loads(urllib.request.urlopen(url).read())


def wait_for(fn, secs=10):
    end = time.time() + secs
    while time.time() < end:
        v = fn()
        if v:
            return v
        time.sleep(0.2)
    return fn()


def run(kind, pw):
    P = port()
    srv = subprocess.Popen([sys.executable, os.path.join(HERE, "fakecf.py"), SRC, str(P)])
    time.sleep(1.0)
    base = f"http://127.0.0.1:{P}"
    app = f"{base}/p/TOK/"
    ops = lambda: get(f"{base}/__ops")["ops"]
    try:
        if kind == "webkit":
            browser = pw.webkit.launch()
        else:
            browser = pw.chromium.launch(executable_path="/Applications/Brave Browser.app/Contents/MacOS/Brave Browser")
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, service_workers="allow")
        page = ctx.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        print(f"\n[{kind}] first visit signs in")
        page.goto(app)
        page.wait_for_url(lambda u: "/login" in u, timeout=10000)
        check("localhost" in page.url, "no sign-in yet: sent to the sign-in page")
        page.click("#go")
        page.wait_for_url(lambda u: u.startswith(app), timeout=10000)
        page.wait_for_selector(".tile", timeout=10000)
        ctl = page.evaluate("navigator.serviceWorker.ready.then(() => true)")
        page.reload()
        page.wait_for_selector(".tile", timeout=10000)
        check(page.evaluate("!!navigator.serviceWorker.controller"), "the offline helper (service worker) is running")
        time.sleep(1.5)     # let the shell cache fill

        print(f"[{kind}] signed in: an edit syncs")
        page.locator(".tile").nth(0).click()
        page.get_by_role("button", name="★★", exact=True).click()
        check(wait_for(lambda: len(ops()) == 1), "the star reached Cloudflare")
        page.keyboard.press("Escape")

        print(f"[{kind}] sign-in runs out: edits wait on the phone")
        ctx.clear_cookies()
        page.reload()
        page.wait_for_selector(".tile", timeout=10000)
        check(page.url.startswith(app), f"the app still opens from its saved copy (at {page.url})")
        pill = lambda: page.inner_text("#syncPill")
        check(wait_for(lambda: "Sign in" in pill()), f"the sync button says to sign in ({pill()!r})")
        page.locator(".tile").nth(1).click()
        page.get_by_role("button", name="★★★", exact=True).click()
        time.sleep(2)
        check(len(ops()) == 1, "nothing was sent while signed out")
        check(wait_for(lambda: "Sign in to sync · 1" in pill()), f"the button counts the waiting edit ({pill()!r})")
        page.reload()
        page.wait_for_selector(".tile", timeout=10000)
        check(wait_for(lambda: "Sign in to sync · 1" in pill()), f"after reopening, the edit is still waiting ({pill()!r})")

        print(f"[{kind}] a page that isn't an answer never counts as sent")
        urllib.request.urlopen(f"{base}/__ctl?mode=html200").read()
        ctx.add_cookies([{"name": "CF_Authorization", "value": "ok", "url": base}])
        page.reload()
        page.wait_for_selector(".tile", timeout=10000)
        time.sleep(3)
        check(len(ops()) == 1, "nothing recorded by the inbox")
        check("1" in pill() and "Synced" not in pill(), f"the edit is still waiting ({pill()!r})")
        urllib.request.urlopen(f"{base}/__ctl?mode=normal").read()
        ctx.clear_cookies()
        page.reload()
        page.wait_for_selector(".tile", timeout=10000)
        wait_for(lambda: "Sign in" in pill())

        print(f"[{kind}] signing in again sends what waited")
        page.click("#syncPill")
        page.wait_for_url(lambda u: "/login" in u, timeout=10000)
        check(True, "the sync button opens the sign-in page")
        page.click("#go")
        page.wait_for_url(lambda u: u.startswith(app), timeout=10000)
        page.wait_for_selector(".tile", timeout=10000)
        check(wait_for(lambda: len(ops()) == 2, 15), f"the waiting star arrived ({len(ops())} edits at the inbox)")
        got = ops()
        check(len(got) == 2 and got[1]["op"] == "rate" and got[1]["value"] == 3 and got[0]["id"] != got[1]["id"],
              "it's the right edit, sent once")
        check("signin" not in page.url, f"the address is clean again ({page.url})")
        check(wait_for(lambda: "Sign in" not in pill()), f"the sync button is back to normal ({pill()!r})")
        check(not errors, f"no page errors {errors[:3]}")
        browser.close()
    finally:
        srv.terminate()


with sync_playwright() as pw:
    for k in WHICH:
        try:
            run(k, pw)
        except Exception as ex:
            FAILS.append(f"{k}: {ex}")
            print("  FAIL", k, ex)
print("\nOK" if not FAILS else f"\nFAILED {len(FAILS)}: " + "; ".join(FAILS))
sys.exit(1 if FAILS else 0)
