#!/bin/sh
# Builds dist/index.js and dist/worker.js from tombl's runtime plus the WALI bridge.
set -e
cd "$(dirname "$0")"
ESBUILD="npx -y esbuild@0.24.2"
COMMON="--bundle --format=esm --platform=browser --target=es2022 --alias:@lowland/bytes=./tombl/bytes/src/index.ts --legal-comments=inline"
$ESBUILD tombl/kernel/src/index.ts --outfile=dist/index.js $COMMON
$ESBUILD tombl/kernel/src/worker.ts --outfile=dist/worker.js $COMMON
