#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Dirk Louwers
#
# Writes the course initramfs (newc cpio, gzipped, reproducible):
#   /init            init (this dir, WALI)
#   /dev/console     char 5:1, so PID 1 has stdio
#   /opt/wali/...    the course files (PAYLOAD), without rust/ (that is the
#                    lazy disk; init mounts it there). For the Nushell
#                    course PAYLOAD is just bin/nu (init runs it from there)
#                    and Nushell's licence.
# usage: pack-initramfs.py PAYLOAD OUT.cpio.gz
import gzip, os, stat, sys

here = os.path.dirname(os.path.abspath(__file__))
payload, out = sys.argv[1], sys.argv[2]
entries = []  # (name, mode, data or None, rdev)

def add_dir(name): entries.append((name, stat.S_IFDIR | 0o755, None, (0, 0)))
def add_file(name, path, mode=None):
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode):
        entries.append((name, stat.S_IFLNK | 0o777, os.readlink(path).encode(), (0, 0)))
    else:
        entries.append((name, stat.S_IFREG | (mode or stat.S_IMODE(st.st_mode)), open(path, "rb").read(), (0, 0)))

add_dir("dev")
entries.append(("dev/console", stat.S_IFCHR | 0o600, None, (5, 1)))
add_file("init", os.path.join(here, "init"), 0o755)
add_dir("opt"); add_dir("opt/wali")
# The toolchain disk's mount point, for a payload that has the toolchain.
if os.path.isdir(os.path.join(payload, "rust")): add_dir("opt/wali/rust")
for root, dirs, files in os.walk(payload):
    dirs.sort(); files.sort()
    rel = os.path.relpath(root, payload)
    if rel == "rust" or rel.startswith("rust/"):
        dirs[:] = []; continue
    if rel != ".":
        add_dir("opt/wali/" + rel)
    for f in files:
        r = f if rel == "." else rel + "/" + f
        add_file("opt/wali/" + r, os.path.join(root, f))

def hdr(ino, name, mode, size, rdev):
    nb = name.encode() + b"\0"
    h = b"070701" + b"".join(b"%08X" % v for v in (
        ino, mode, 0, 0, 1, 0, size, 0, 0, rdev[0], rdev[1], len(nb), 0))
    return h + nb + b"\0" * ((4 - (len(h) + len(nb)) % 4) % 4)

buf = bytearray()
for i, (name, mode, data, rdev) in enumerate(entries, 1):
    data = data or b""
    buf += hdr(i, name, mode, len(data), rdev) + data + b"\0" * ((4 - len(data) % 4) % 4)
buf += hdr(0, "TRAILER!!!", 0, 0, (0, 0))
buf += b"\0" * ((512 - len(buf) % 512) % 512)
with open(out, "wb") as f:
    f.write(gzip.compress(bytes(buf), 6, mtime=0))
print(f"{out}: {len(entries)} entries, {len(buf) >> 20} MiB raw, {os.path.getsize(out) >> 20} MiB gzipped")
