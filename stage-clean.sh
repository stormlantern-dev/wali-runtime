#!/bin/bash
# Assembles /mnt/games2/rust-wali-build/proto-site-clean like the prototype's
# stage.sh, but with lot/dist pointing at this repo's build. Serve it with:
#   node /home/dirk/Documents/projects/tech-course-rust/scripts/serve.mjs \
#     /mnt/games2/rust-wali-build/proto-site-clean --isolate --pages-cache --port 8092
set -e
B=/mnt/games2/rust-wali-build; S=$B/proto-site-clean
HERE=/home/dirk/Documents/projects/tech-course-rust/proto/lot; REPO=/home/dirk/Documents/projects/tech-course-rust
A=$B/proto-assets/lot; GW=/home/dirk/Documents/projects/tech-course/node_modules/ghostty-web
rm -rf $S; mkdir -p $S/lot $S/vendor/ghostty-web
ln -s $HERE/index.html $HERE/main.js $REPO/web/course-fs.js $REPO/web/style.css $S/
ln -s $REPO/web/fonts $S/fonts
ln -s $GW/dist/ghostty-web.js $GW/dist/ghostty-vt.wasm $GW/dist/__vite-browser-external-2447137e.js $S/vendor/ghostty-web/
ln -s $B/src/wali-runtime/dist $S/lot/dist
ln -s $B/tools/kernel/out/vmlinux.wasm $S/lot/vmlinux.wasm   # the kernel (GPL), our build (tools/kernel/build.sh)
ln -s $A/rootfs-lean.manifest.json $A/rootfs-lean.data $A/wisp-transport.js $A/wisp-slirp.mjs $S/lot/
ln -s $B/payload/initramfs.cpio $B/payload/initramfs-lean.cpio.gz $S/lot/
ln -s $B/proto-assets/rustdisk $S/rustdisk
