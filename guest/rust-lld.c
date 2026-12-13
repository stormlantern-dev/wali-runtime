// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// rustc calls `rust-lld -flavor wasm ...` from the target's bin dir. This runs
// the toolchain's lld with what a WALI program needs on top: the WALI runtime
// object, compiler builtins, and the memory and table exports the kernel's
// loader expects. (It was a shell script; the guest has no shell.)
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#define SC "/opt/wali/rust/lib/rustlib/wasm32-wali-linux-musl/lib/self-contained"

int main(int argc, char **argv) {
  static const char *extra[] = {
    SC "/wali_rt.o", SC "/libclang_rt.builtins.a", "--import-memory", "--export-table",
    "--export=__heap_base", "--export=__data_end", "-zstack-size=8388608",
  };
  int n = sizeof extra / sizeof *extra;
  char **av = calloc(argc + n + 1, sizeof *av);
  if (!av) return 1;
  av[0] = "lld";
  for (int i = 1; i < argc; i++) av[i] = argv[i];
  for (int i = 0; i < n; i++) av[argc + i] = (char *)extra[i];
  execv("/opt/wali/bin/lld", av);
  perror("rust-lld: exec /opt/wali/bin/lld");
  return 127;
}
