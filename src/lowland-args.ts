// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// `linux.get_args_length` and `linux.get_args`: how programs built for the
// older Lowland user ABI (the busybox in our initramfs and rootfs) fetch
// their argument block. The kernel exports the block's length, and its
// wasm_get_args syscall copies the block into user memory. The current ABI
// makes that syscall from libc itself, so tombl's worker has neither import.

import type { UserExtensionHost } from "./extension.ts";

const SYS_wasm_get_args = 245;

export function lowland_args_import_supported(module: string, name: string, kind: string): boolean {
  return module === "linux" && kind === "function" && (name === "get_args_length" || name === "get_args");
}

export function lowland_args_imports(host: UserExtensionHost): Record<string, WebAssembly.ImportValue> {
  const length = (): number => {
    const f = (host.kernel.exports as unknown as { get_args_length?: () => number }).get_args_length;
    return typeof f === "function" ? f() >>> 0 : 0;
  };
  return {
    get_args_length: length,
    get_args: (buf: number) => host.syscall(SYS_wasm_get_args, buf, length(), 0, 0, 0, 0),
  };
}
