#!/bin/bash
# SPDX-License-Identifier: MIT
# Copyright (c) 2026 Dirk Louwers
#
# A directory as a disk the course page loads lazily (web/wali.js in the
# course repo): a read-only ext4 (no journal), cut into 1 MiB chunks. Each
# chunk that is not all zeros is gzipped and named by the sha256 of its
# contents, so a rebuild only changes the chunks that changed and caches stay
# valid. The same as the toolchain recipe's mk-rustdisk.sh, for any tree.
#   guest/mk-disk.sh SRC OUT LABEL UUID     → OUT/manifest.json, OUT/c/<hash>.gz
# The Nushell course's disk is bin/nu and its licence, mounted by init at
# /opt/wali/nu (kernel argument wali_disk=/opt/wali/nu).
set -e
SRC=${1:?SRC}; OUT=${2:?OUT}; LABEL=${3:?LABEL}; UUID=${4:?UUID}
IMG=$(mktemp)
trap 'rm -f $IMG' EXIT
mib=$(( $(du -sm $SRC | cut -f1) * 115 / 100 + 16 ))
rm -f $IMG
# Fixed UUID, hash seed and clock: the same tree gives the same image.
export E2FSPROGS_FAKE_TIME=1796342400
mke2fs -q -t ext4 -b 4096 -m 0 -O ^has_journal -L $LABEL -U $UUID \
  -E root_owner=0:0,hash_seed=$UUID -d $SRC $IMG ${mib}M
e2fsck -fn $IMG >/dev/null
resize2fs -M $IMG >/dev/null 2>&1
mkdir -p $OUT/c
python3 -I - $IMG $OUT <<'EOF'
import gzip, hashlib, json, os, sys
img, out = sys.argv[1], sys.argv[2]
CH = 1 << 20
size = os.path.getsize(img)
chunks, packed, new = [], 0, 0
with open(img, 'rb') as f:
    while True:
        b = f.read(CH)
        if not b:
            break
        if not b.strip(b'\0'):
            chunks.append(None)
            continue
        h = hashlib.sha256(b).hexdigest()[:20]
        chunks.append(h)
        p = os.path.join(out, 'c', h + '.gz')
        if not os.path.exists(p):
            with open(p + '.tmp', 'wb') as g:
                g.write(gzip.compress(b, 9, mtime=0))
            os.replace(p + '.tmp', p)
            new += 1
        packed += os.path.getsize(p)
used = set(c for c in chunks if c)
for name in os.listdir(os.path.join(out, 'c')):
    if name.endswith('.gz') and name[:-3] not in used:
        os.remove(os.path.join(out, 'c', name))
m = {'size': size, 'chunk': CH, 'chunks': chunks}
with open(os.path.join(out, 'manifest.json'), 'w') as g:
    json.dump(m, g, separators=(',', ':'))
print(f"image {size / 2**20:.0f} MiB, {len(used)} chunks ({chunks.count(None)} zero), "
      f"{packed / 2**20:.1f} MiB gzipped, {new} new")
EOF
