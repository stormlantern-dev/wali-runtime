// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// The seam between tombl's worker (tombl/kernel/src/worker.ts) and the
// imports this repository adds for user programs: the WALI bridge
// (src/wali/), WASI preview 1 for wasip1 programs (src/wali/wasi.ts), and the argument imports of the older Lowland user ABI
// (src/lowland-args.ts).

import type { Instance, UserContext } from "../tombl/kernel/src/wasm.ts";
import { lowland_args_imports, lowland_args_import_supported } from "./lowland-args.ts";
import { is_wali_module, wali_import_supported, wali_process } from "./wali/bridge.ts";
import { is_wasi_module, wasi_import_supported, wasi_process } from "./wali/wasi.ts";

export interface UserExtensionHost {
  /** The process's module and memory. */
  context: UserContext;
  /** This worker's kernel instance. */
  kernel: Instance;
  /** The worker's syscall entry: it throws to restart the call loop after execve. */
  syscall(nr: number, a0: number, a1: number, a2: number, a3: number, a4: number, a5: number): number;
  /** The user instance, once created. */
  instance(): WebAssembly.Instance | null;
}

export interface UserExtension {
  /** Import namespaces added to the user instance; `linux` is merged. */
  imports: Record<string, Record<string, WebAssembly.ImportValue>> & {
    linux?: Record<string, WebAssembly.ImportValue>;
  };
  /** A clone child's entry point, when the extension starts it itself. */
  entry?(fn: number, arg: number): (() => void) | undefined;
  /** Delivers an SA_SIGINFO signal, returning the siginfo copy result. */
  siginfo_handler?(fn: number, sig: number): number;
}

/** Whether a user module import outside tombl's own set can be supplied. */
export function extra_user_import_supported(module: string, name: string, kind: string): boolean {
  return (
    wali_import_supported(module, name, kind) ||
    wasi_import_supported(module, name, kind) ||
    lowland_args_import_supported(module, name, kind)
  );
}

export function user_extension(host: UserExtensionHost): UserExtension {
  if (is_wali_module(host.context.module)) return wali_process(host);
  if (is_wasi_module(host.context.module)) return wasi_process(host);
  return { imports: { linux: lowland_args_imports(host) } };
}
