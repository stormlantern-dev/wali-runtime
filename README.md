# wali-runtime

tombl's Linux-in-wasm runtime (`@lowland/kernel`, from
[tombl/distro](https://github.com/tombl/distro) at 7627e66) with a bridge
that runs WALI programs, wasm32 modules built for the
[WebAssembly Linux Interface](https://github.com/arjunr2/WALI) (Rust's
`wasm32-wali-linux-musl` target, wali-musl), as ordinary user processes of
the guest kernel.

    ./build.sh          # dist/index.js, dist/worker.js (esbuild 0.24.2)
    ./stage-clean.sh    # the served test folder, /mnt/games2/rust-wali-build/proto-site-clean
    node tools/drive.mjs --nu -- 'rustc -V'   # boot it headless and run a line in nu

## Layout

- `tombl/`: tombl's `packages/kernel` and `packages/bytes`, MIT, vendored.
- `src/extension.ts`: the seam between tombl's worker and the code here.
- `src/wali/bridge.ts`: the WALI imports: syscall translation (numbers,
  legacy x86-64 syscalls to their `*at` forms, 64-bit arguments as register
  pairs, struct layouts), start-up helpers, clone and threads, signals.
- `src/wali/memory.ts`: the process address space (mmap and friends): the
  guest kernel does not manage wasm user memory.
- `src/lowland-args.ts`: `linux.get_args_length` / `linux.get_args`, the
  argument imports of the older Lowland user ABI that our busybox uses.

## Changes to tombl's files

`tombl/kernel/src/worker.ts`:
- imports `user_extension` from `src/extension.ts`;
- `create_instance`: the syscall wrapper is a named function, passed to
  `user_extension(...)`, whose import namespaces are merged into the user
  instance's imports (`linux` merged, others added);
- `switch_entry`: a clone child's entry may come from the extension (WALI
  `__wasm_thread_spawn` start functions take `(tid, arg)`);
- `call_siginfo_handler`: the extension may deliver SA_SIGINFO signals
  itself (WALI handlers take the LP64 siginfo layout; no trampoline).

`tombl/kernel/src/wasm.ts`:
- `user_module_imports_supported` also accepts imports for which
  `extra_user_import_supported` (src/extension.ts) is true;
- `memory_bytes` refreshes a shared memory's view once with `grow(0)` when
  the requested range lies past it: a WALI thread may have grown the memory
  from another worker.

## WALI ABI notes

- Pointers arrive as i32 and are treated as unsigned. Syscalls return i64;
  addresses above 2 GiB are returned zero-extended.
- The address space: 4 KiB pages handed out from a bitmap that lives in the
  process's own memory after `__heap_base` (so every thread of a process
  shares it, and execve starts afresh). File mappings are read into memory;
  writable `MAP_SHARED` file mappings are written back on `msync`, `munmap`,
  `execve` and exit. `brk` never moves (libc then uses mmap).
- The environment reaches wali-musl as a file of `NAME=value` lines: an
  unnamed file (memfd, else `O_TMPFILE` in /dev/shm or /tmp) named through
  `/proc/self/fd/N`, closed once libc has read it.
- `__clone` maps to the guest's clone with an explicit entry point. A
  `CLONE_VM` child shares the memory only if the module's clone entry sets
  its own stack pointer and TLS (wali-musl with the `__lot_clone_sets_sp`
  marker export); otherwise it gets a copy.
- `__wasm_thread_spawn` is a `CLONE_THREAD` clone whose entry calls the
  start function with `(gettid(), arg)`.
