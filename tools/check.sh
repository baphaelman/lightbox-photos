#!/bin/bash
# The photo-file test: makes every kind of edit on copies of a few real photos in a temporary folder,
# using a separate test Lightbox, and checks what ends up in the files. Never touches the real library.
# Exits non-zero if anything is wrong. The pre-commit hook runs this; so can you, any time.
cd "$(dirname "$0")/.." || exit 1
exec /usr/bin/python3 tools/test_writes.py "$@"
