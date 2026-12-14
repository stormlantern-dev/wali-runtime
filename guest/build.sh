#!/bin/sh
# Builds init and rust-lld (WALI) with the same link flags as the toolchain's binaries.
set -e
S=${WALI_SYSROOT:?set WALI_SYSROOT to the wali-musl sysroot (see the toolchain recipe)}
cd "$(dirname "$0")"
clang --target=wasm32-linux-muslwali --sysroot=$S -O2 -pthread -matomics -mbulk-memory -mmutable-globals -msign-ext -c init.c -o init.o
wasm-ld --shared-memory --import-memory --export-table --export=__heap_base --export=__data_end -zstack-size=65536 --max-memory=4294967296 \
  -o init $S/lib/crt1-command.o $S/lib/wali_rt.o init.o -L$S/lib -lc $S/lib/libclang_rt.builtins.a
clang --target=wasm32-linux-muslwali --sysroot=$S -O2 -pthread -matomics -mbulk-memory -mmutable-globals -msign-ext -c rust-lld.c -o rust-lld.o
wasm-ld --shared-memory --import-memory --export-table --export=__heap_base --export=__data_end -zstack-size=65536 --max-memory=4294967296 \
  -o rust-lld $S/lib/crt1-command.o $S/lib/wali_rt.o rust-lld.o -L$S/lib -lc $S/lib/libclang_rt.builtins.a
