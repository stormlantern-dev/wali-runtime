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

## Results (2026-12-13)

proto-bench, seconds. "old" is the existing runtime on :8090, "new" is this
runtime on :8092. Each cell shows run 1 / run 2.

| command | old | new |
|---|---|---|
| prompt | 3.2 / 3.2 | 2.2 / 1.9 |
| `rustc -V` | 1.3 / 1.0 | 0.9 / 0.8 |
| `cargo -V` | 0.6 / 0.6 | 0.5 / 0.4 |
| `1..30 \| each { ^true } \| length` | 1.9 / 1.7 | 1.9 / 1.5 |
| pmdemo `cargo build` (network) | 51.8 / 54.6 | 50.9 / 46.8 |
| pmdemo `cargo run --offline` | 0.6 / 0.7 | 0.7 / 0.7 |
| `cargo new hello; cargo add rand; cargo build` | 20.5 / 21.9 | 18.3 / 18.0 |
| pmdemo `cargo clippy` | 16.2 / 16.8 | 14.4 / 14.4 |
| `rustfmt` then `rustfmt --check` | – / 0.7 | – / 0.5 |
| `^rustc --print target-list \| ^nu --stdin ...` | 1.2 / 1.2 | 1.0 / 1.0 |
| `^cargo --list \| ^grep build` | 0.5 / 0.5 | 0.5 / 0.5 |

`rustfmt --check src/main.rs` in pmdemo exits 1 on both runtimes, and it
should: that file is not rustfmt-formatted, and rustfmt prints the correct
diff. After formatting a copy, `--check` passes.

On both runtimes, Ctrl-C interrupts `^sleep 100`, `^nu -c "loop { sleep
100ms }"` and a running `cargo build`, and the prompt comes back.
A pure compute loop (`^nu -c "mut i = 0; loop { $i = $i + 1 }"`) cannot be
interrupted on either runtime. Signals are only delivered at syscall
boundaries.

`tests/stress.rs` passes in the guest: 4 threads with mixed allocation sizes,
about 1 GiB of 64 MiB blocks, file I/O into high buffers, spawning rustc from a
thread, and a pipe between two children. Both runtimes refuse allocations past
about 960 MiB, because of the guest memory maximum. The first run after page
load took more than 25 s on both runtimes; later runs take about 2 s.

### `?root=clean` (guest/init.c PID 1, tombl's erofs rootfs, overlay)

| command | s |
|---|---|
| prompt | 1.5 |
| `rustc -V` / `cargo -V` | 0.8 / 0.4 |
| `1..30 \| each { ^true } \| length` | 1.3 |
| pmdemo `cargo build` / `cargo run --offline` | 38.5 / 0.4 |
| `cargo new hello; cargo add rand; cargo build` | 14.7 |
| pmdemo `cargo clippy` | 10.6 |
| `rustfmt` then `rustfmt --check` | 0.5 (plain `--check`: exit 1, unformatted file) |
| `^rustc ... \| ^nu --stdin ...` / `^cargo --list \| ^grep build` | 0.5 / 0.3 |
