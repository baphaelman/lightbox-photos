# Lightbox

A keyboard-first photo organizer for the Mac that runs in your browser and keeps everything in the photo files themselves.

![The grid: one month of photos, stars and the panel on the right](docs/screenshots/grid.jpg)

Lightbox is a personal tool, built for one person's library and shared as is. It was written with AI coding agents. It works on macOS only, and nobody provides support for it.

## What it does

- **Browse by month.** Photos live in plain folders, `~/Desktop/pics/<year>/<month>/` (for example `2026/december`). Lightbox opens on the newest month.
- **Rate fast.** Press 1, 2 or 3 for stars, 4 for the best of the best, and X to reject. Press V to compare photos side by side.
- **Tag, place and sort into albums,** with T and A. Tags can sit inside other tags ("brooklyn" inside "new york"), and a filter on the outer tag finds both.
- **Fix without losing the original.** Rotate with L and R, crop with C, brighten with B.
- **Suggestions made on your Mac.** Apple Vision proposes scene tags, a face model groups faces so you can name people once, and a guesser learns from the tags you confirm. Nothing leaves your Mac for this. Scene and face suggestions only go into your files once you keep them.
- **Search for anything with F.** Places, albums, tags, saved searches and every command are a few letters away.
- **Your files are the record.** Stars, tags, albums, rotation, crop and brightness are written into each photo (XMP and EXIF) and mirrored to Finder tags. The app's own caches can be deleted at any time.

| | |
|---|---|
| ![The big view with the filmstrip](docs/screenshots/big-view.jpg) | ![Comparing two photos](docs/screenshots/compare.jpg) |
| ![The sidebar, with places, albums and tags](docs/screenshots/sidebar.jpg) | ![Tagging and placing with T](docs/screenshots/tags.jpg) |

### Optional extras (need a free Cloudflare account)

- **Shared galleries:** a secret link to a set of photos. Friends circle the ones they want and download them.
- **Phone app:** a private copy of your library on your phone, with offline edits that sync back to the Mac.
- **Off-site backup:** a nightly mirror of your photos to Cloudflare R2, with 30 days of old versions (`tools/backup.py`).

## Running it

You need:

- macOS, with the system Python (`/usr/bin/python3`)
- [ExifTool](https://exiftool.org) (`brew install exiftool`)
- Python packages: `pip3 install --user pillow numpy opencv-python segno`
- Optional: `ffmpeg` (shared videos), `rclone` (backup), and Node.js (the Cloudflare features install their own `wrangler`)
- Optional, for faces: OpenCV's [YuNet](https://github.com/opencv/opencv_zoo/tree/main/models/face_detection_yunet) (`face_detection_yunet_2023mar.onnx`) and [SFace](https://github.com/opencv/opencv_zoo/tree/main/models/face_recognition_sface) (`face_recognition_sface_2021dec.onnx`) models, in `~/Library/Application Support/Lightbox/models/`

Then:

```sh
git clone https://github.com/baphaelman/lightbox-photos.git lightbox
cd lightbox
python3 server.py
```

Open http://localhost:4747. Lightbox reads the photos in `~/Desktop/pics` and creates that folder if it's missing.

**Lightbox writes into your photo files.** It edits metadata only and never the picture itself, and it has a test suite for exactly that (`tools/check.sh`). Even so, keep a backup before you point it at photos you care about.

### Try it on demo photos first

```sh
python3 tools/demo/make_demo.py
```

This downloads about 50 free stock photos into `/tmp/lightbox-demo`, adds some stars, tags and albums, and starts a separate Lightbox on http://localhost:4800. Your own photos are never read. The screenshots above were made this way.

## How it's built

| Part | What it is |
|---|---|
| `server.py` | Python 3, Pillow and ExifTool. It serves the app on `localhost:4747` and handles reading, writing, undo, faces, suggestions and imports. |
| `static/` | The whole front end: plain JavaScript with no build step. |
| `share.py`, `gallery/` | Shared galleries, deployed to Cloudflare Workers. |
| `phone.py`, `phone/` | The phone app and its sync, through a Cloudflare Worker and KV. |
| `tools/classify.swift` | Apple Vision scene labels. |
| `tools/backup.py` | The R2 backup. |
| `tools/check.sh` | The write test: every kind of edit on copies of photos, checked byte by byte. |

## Security

- **The app only listens on `127.0.0.1`.** It refuses requests whose `Host` isn't `localhost`, which blocks DNS rebinding. Every change needs a custom header that a page on another site can't send. Modern browsers also label requests that other websites start (`Sec-Fetch-Site`), and Lightbox refuses those. It has no other login, so any program running on your Mac can use it.
- **Shared galleries and the phone app** are protected only by a random part of their link: 128 bits for a gallery, 192 bits for the phone. Anyone who has a link can see what's behind it. The phone link also lets its holder rate, tag, upload, and move photos to the Trash. Treat these links like passwords. To replace the phone link, delete `token` from `~/Library/Application Support/Lightbox/phone.json` and restart Lightbox. The next phone sync takes the old link down.
- **Shared photos keep their location.** Full-size downloads from a gallery carry the photo's GPS position, date and camera details. Tags and stars are taken out.
- **Files sent from the phone** are only accepted if they look like photos or videos. No name containing a line break ever reaches ExifTool.
- **Cloudflare sign-in** goes through `wrangler login` and stays in wrangler's own config. The backup keys stay in the macOS Keychain. Nothing secret is stored in this repository.

If you find a security problem, please open an issue without the details and ask for a private way to send them.

## Credits

The demo photos come from [Unsplash](https://unsplash.com/license), served by [Lorem Picsum](https://picsum.photos). `make_demo.py` writes each photographer's name next to their photo in `CREDITS.txt`. The photos inside the screenshots stay under the Unsplash License. The MIT license below covers the code and this text, not those photos.

## License

See [LICENSE](LICENSE).
