#!/usr/bin/env python3
"""Off-site backup of ~/Desktop/pics (and Lightbox's own state) to Cloudflare R2, with 30 days of old versions.

    python3 tools/backup.py --now                    # back up now
    python3 tools/backup.py --restore-test 2026/november   # download one folder and compare it with the Mac
    python3 tools/backup.py --due                    # exit 0 if a backup is due (what Lightbox asks every few minutes)

Lightbox's server starts it once a day, whenever the Mac is awake and no photo has been edited for 10 minutes.
It has to be the server: macOS doesn't let background jobs read the Desktop, but what the server starts can.

In the bucket:
  pics/                 a mirror of ~/Desktop/pics
  lightbox-state/       Lightbox's Application Support folder (albums, tag categories, galleries, people...)
  extra/finder-tags.json  every photo's Finder tags (rclone can't carry them; the HEIC and videos have no other copy)
  extra/index.json        Lightbox's photo list: which file each photo id was. Ids are the files' inode numbers, and
                          restored files get new ones, so face names and gallery contents need this to be re-linked.

Putting back one photo from the backup: copy it ONTO the existing file (cp old.JPG ~/Desktop/pics/.../name.JPG),
which keeps the file's identity; replacing the file makes Lightbox see a new photo.
  old/<date>/...        whatever a backup replaced or deleted; a bucket rule removes old/ after 30 days
Files are compared by checksum: Lightbox keeps a photo's modification date when it writes stars and tags into it.

The result goes to Application Support/Lightbox/backup.json, which Lightbox's status bar reads.
Keys: the R2 token's Access Key ID and Secret, in the login Keychain under "Lightbox backup".
"""
import ctypes
import ctypes.util
import fcntl
import hashlib
import json
import os
import plistlib
import shutil
import subprocess
import sys
import tempfile
import time

HOME = os.path.expanduser("~")
PICS = os.path.join(HOME, "Desktop", "pics")
SUPPORT = os.path.join(HOME, "Library/Application Support/Lightbox")
CACHE = os.path.join(HOME, "Library/Caches/Lightbox")
STATUS = os.path.join(SUPPORT, "backup.json")
LOG = os.path.join(HOME, "Library/Logs/lightbox-backup.log")
LOCK = os.path.join(CACHE, "backup.lock")
RCLONE = shutil.which("rclone") or "/opt/homebrew/bin/rclone"
BUCKET = "lightbox-backup"
KEYCHAIN = "Lightbox backup"
REMOTE = "r2:" + BUCKET
DUE_AFTER = 20 * 3600       # back up when the last good backup is this old
RETRY_AFTER = 3600          # after a failure, wait this long before trying again
SHRINK = 0.5                # pause if pics suddenly has fewer than half the files of the last backup
EXCLUDE_STATE = ["models/**", "before-*/**", "*.log", "*.tmp", "backup.json", ".DS_Store"]


def log(*a):
    with open(LOG, "a") as f:
        f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + " ".join(str(x) for x in a) + "\n")


def status():
    try:
        with open(STATUS) as f:
            return json.load(f)
    except Exception:
        return {}


def save_status(**kw):
    st = status()
    st.update(kw)
    tmp = STATUS + ".tmp"
    with open(tmp, "w") as f:
        json.dump(st, f, indent=1)
    os.replace(tmp, STATUS)
    return st


def keychain(account):
    r = subprocess.run(["/usr/bin/security", "find-generic-password", "-s", KEYCHAIN, "-a", account, "-w"],
                       capture_output=True, text=True)
    return r.stdout.strip() if r.returncode == 0 else None


def account_id():
    try:
        with open(os.path.join(SUPPORT, "shares.json")) as f:
            return json.load(f)["cloud"]["account"]
    except Exception:
        return None


def configured():
    return bool(status().get("configured")) and keychain("access-key-id") and keychain("secret-access-key")


def rclone_env():
    acct, key, secret = account_id(), keychain("access-key-id"), keychain("secret-access-key")
    if not (acct and key and secret):
        raise Problem("Backup isn't set up: the Cloudflare key is missing from the Keychain")
    conf = os.path.join(CACHE, "rclone.conf")      # empty: everything is set here, this only keeps rclone quiet
    if not os.path.exists(conf):
        open(conf, "w").close()
    return dict(os.environ, PATH="/opt/homebrew/bin:/usr/bin:/bin", RCLONE_CONFIG=conf,
                RCLONE_CONFIG_R2_TYPE="s3", RCLONE_CONFIG_R2_PROVIDER="Cloudflare",
                RCLONE_CONFIG_R2_ACCESS_KEY_ID=key, RCLONE_CONFIG_R2_SECRET_ACCESS_KEY=secret,
                RCLONE_CONFIG_R2_ENDPOINT=f"https://{acct}.r2.cloudflarestorage.com",
                RCLONE_CONFIG_R2_NO_CHECK_BUCKET="true")


class Problem(Exception):
    """Something the user should read in the status bar, in plain words."""


def rclone(env, *args):
    """Run rclone; its messages go to the backup log. Raises Problem with a plain reason if it fails."""
    fd, runlog = tempfile.mkstemp(prefix="rclone-", suffix=".log")
    os.close(fd)
    try:
        r = subprocess.run([RCLONE, *args, "--log-file", runlog, "--log-level", "NOTICE"], env=env,
                           capture_output=True, text=True)
        with open(runlog) as f:
            msgs = f.read()
    finally:
        os.remove(runlog)
    if msgs.strip():
        with open(LOG, "a") as f:
            f.write(msgs)
    if r.returncode:
        low = (msgs + r.stderr).lower()
        if "no such host" in low or "dial tcp" in low or "network is unreachable" in low or "i/o timeout" in low:
            raise Problem("couldn't reach Cloudflare")
        if "accessdenied" in low or "signaturedoesnotmatch" in low or "invalidaccesskeyid" in low or " 403" in low:
            raise Problem("Cloudflare refused the backup key")
        raise Problem("the upload stopped part way")
    return r.stdout


def finder_tags_manifest(path):
    """{relative path: [Finder tags]} for every photo, written to path."""
    libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
    libc.getxattr.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_void_p, ctypes.c_size_t, ctypes.c_uint32, ctypes.c_int]
    libc.getxattr.restype = ctypes.c_ssize_t
    name = b"com.apple.metadata:_kMDItemUserTags"
    out = {}
    for d, _, files in os.walk(PICS):
        for f in files:
            if f.startswith("."):
                continue
            p = os.path.join(d, f)
            size = libc.getxattr(p.encode(), name, None, 0, 0, 0)
            if size <= 0:
                continue
            buf = ctypes.create_string_buffer(size)
            n = libc.getxattr(p.encode(), name, buf, size, 0, 0)
            try:
                out[os.path.relpath(p, PICS)] = [str(t) for t in plistlib.loads(buf.raw[:n])]
            except Exception:
                pass
    with open(path, "w") as f:
        json.dump(out, f, indent=0, sort_keys=True, ensure_ascii=False)
    return len(out)


def count_files():
    return sum(1 for _, _, fs in os.walk(PICS) for f in fs if not f.startswith("."))


def due(now=None):
    """Is a backup due? Nightly, or late if the Mac slept through the night."""
    if not configured():
        return False
    st = status()
    if st.get("running") and time.time() - st.get("startedAt", 0) < 6 * 3600:
        return False
    now = now or time.time()
    if now - (st.get("lastOk") or 0) < DUE_AFTER:
        return False
    failed_last = (st.get("lastTry") or 0) > (st.get("lastOk") or 0)
    return not failed_last or now - st["lastTry"] > RETRY_AFTER


def backup(allow_shrink=False):
    lockf = open(LOCK, "w")
    try:
        fcntl.flock(lockf, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        log("another backup is already running")
        return 1
    started = time.time()
    save_status(running=True, startedAt=started, lastTry=started)
    log("backup started")
    try:
        n = count_files() if os.path.isdir(PICS) else 0
        if not n:
            raise Problem("the pics folder is missing or empty")
        before = status().get("files") or 0
        if before and n < before * SHRINK and not allow_shrink:
            raise Problem(f"pics has {n:,} photos, the backup {before:,}. Deleted on purpose? ⌘K → Back up now")
        env = rclone_env()
        stamp = time.strftime("%Y-%m-%d-%H%M")
        report = os.path.join(CACHE, "backup-report.txt")
        common = ["--checksum", "--fast-list", "--transfers", "8", "--checkers", "16", "--retries", "5",
                  "--low-level-retries", "20"]
        rclone(env, "sync", PICS, f"{REMOTE}/pics", "--backup-dir", f"{REMOTE}/old/{stamp}/pics",
               "--exclude", ".DS_Store", "--exclude", "._*", "--combined", report, *common)
        changed = {"+": 0, "*": 0, "-": 0}
        try:
            with open(report) as f:
                for line in f:
                    if line[:1] in changed:
                        changed[line[:1]] += 1
        except OSError:
            pass
        rclone(env, "sync", SUPPORT, f"{REMOTE}/lightbox-state", "--backup-dir", f"{REMOTE}/old/{stamp}/lightbox-state",
               *sum((["--exclude", x] for x in EXCLUDE_STATE), []), *common)
        extra = tempfile.mkdtemp(prefix="lightbox-backup-")
        try:
            tagged = finder_tags_manifest(os.path.join(extra, "finder-tags.json"))
            if os.path.exists(os.path.join(CACHE, "index.json")):
                shutil.copyfile(os.path.join(CACHE, "index.json"), os.path.join(extra, "index.json"))
            rclone(env, "sync", extra, f"{REMOTE}/extra", "--backup-dir", f"{REMOTE}/old/{stamp}/extra", *common)
        finally:
            shutil.rmtree(extra, ignore_errors=True)
        size = lambda p: json.loads(rclone(env, "size", f"{REMOTE}/{p}", "--json", "--fast-list") or "{}")
        cur, old = size("pics"), size("old")
        st = save_status(running=False, lastOk=time.time(), error=None, files=n, bytes=cur.get("bytes", 0),
                         oldBytes=old.get("bytes", 0), oldFiles=old.get("count", 0), took=round(time.time() - started),
                         added=changed["+"], changed=changed["*"], removed=changed["-"], finderTagged=tagged)
        log(f"backup done in {st['took']} s: {n} files, {changed['+']} new, {changed['*']} changed, "
            f"{changed['-']} removed; bucket {cur.get('bytes', 0) / 1e9:.2f} GB + old {old.get('bytes', 0) / 1e9:.2f} GB")
        return 0
    except Problem as ex:
        save_status(running=False, error=str(ex))
        log("backup failed:", ex)
        return 2
    except Exception as ex:
        save_status(running=False, error="something unexpected went wrong")
        log("backup crashed:", repr(ex))
        import traceback
        log(traceback.format_exc())
        return 3
    finally:
        fcntl.flock(lockf, fcntl.LOCK_UN)
        lockf.close()


def md5(path):
    h = hashlib.md5()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def restore_test(rel):
    """Download one folder from the backup into a temporary folder and compare every file with the Mac's."""
    env = rclone_env()
    dest = tempfile.mkdtemp(prefix="lightbox-restore-test-")
    t = time.time()
    try:
        rclone(env, "copy", f"{REMOTE}/pics/{rel}", dest, "--transfers", "8")
        same, differ, missing = 0, [], []
        for d, _, files in os.walk(os.path.join(PICS, rel)):
            for f in files:
                if f.startswith("."):
                    continue
                local = os.path.join(d, f)
                got = os.path.join(dest, os.path.relpath(local, os.path.join(PICS, rel)))
                if not os.path.exists(got):
                    missing.append(f)
                elif md5(got) == md5(local):
                    same += 1
                else:
                    differ.append(f)
        size = sum(os.path.getsize(os.path.join(d, f)) for d, _, fs in os.walk(dest) for f in fs)
        print(f"Restored {rel}: {same + len(differ)} files, {size / 1e6:.0f} MB in {time.time() - t:.0f} s. "
              f"Identical to the Mac's: {same}. Different: {len(differ)} {differ[:5]}. Missing: {len(missing)} {missing[:5]}.")
        return 0 if not differ and not missing else 1
    finally:
        shutil.rmtree(dest, ignore_errors=True)


if __name__ == "__main__":
    args = sys.argv[1:]
    if "--due" in args:
        sys.exit(0 if due() else 1)
    if "--restore-test" in args:
        sys.exit(restore_test(args[args.index("--restore-test") + 1]))
    if "--now" in args:
        sys.exit(backup(allow_shrink="--allow-shrink" in args))
    print(__doc__)
