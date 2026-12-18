# wali-runtime

tombl's Linux-in-wasm runtime (`@lowland/kernel`, from
[tombl/distro](https://github.com/tombl/distro) at 7627e66) with a bridge
that runs WALI programs, wasm32 modules built for the
[WebAssembly Linux Interface](https://github.com/arjunr2/WALI) (Rust's
`wasm32-wali-linux-musl` target, wali-musl), as ordinary user processes of
the guest kernel.

    ./build.sh                         # dist/index.js, dist/worker.js (esbuild 0.24.2)
    WALI_SYSROOT=... guest/build.sh    # guest/init and guest/rust-lld (WALI)
    guest/pack-initramfs.py PAYLOAD OUT.cpio.gz           # the initramfs (init + PAYLOAD at /opt/wali)
    guest/mk-disk.sh SRC OUT LABEL UUID                   # a directory as a lazily loaded disk (1 MiB chunks)

It is the machine of the [Stormlantern Rust course](https://blog.stormlantern.nl/lessons/rust/)
and the Nushell course
([stormlantern-dev/tech-course](https://github.com/stormlantern-dev/tech-course), `web/wali.js`).
The rest of that system:

- the kernel: [stormlantern-dev/linux-wasm](https://github.com/stormlantern-dev/linux-wasm),
  tag `wali-kernel-f11cdab8` (kilian-ai/linux, from tombl/linux), built unchanged with
  `linuxontab_defconfig` and clang 19;
- the toolchain (rustc, cargo, clippy, rustfmt, rust-analyzer, Nushell for
  `wasm32-wali-linux-musl`): [stormlantern-dev/wali-toolchain](https://github.com/stormlantern-dev/wali-toolchain);
- libc: [wali-musl, branch `course`](https://github.com/dlouwers/wali-musl-libc/tree/course).

Overview: [stormlantern.nl/wali-runtime](https://stormlantern.nl/wali-runtime/).

## Layout

- `tombl/`: tombl's `packages/kernel`, `packages/bytes` and
  `packages/linux-guest/src/network.ts` (its userspace TCP/IP stack), MIT, vendored.
- `src/index.ts`: the page entry (dist/index.js): tombl's kernel API plus `cleanNetwork`.
- `src/net/`: the `?net=clean` guest network (below).
- `relay/wisp-relay.mjs`: our Wisp relay.
- `guest/`: PID 1 (`init.c`, WALI), the `rust-lld` wrapper (`rust-lld.c`), the initramfs packer and
  `mk-disk.sh`. The initramfs is the root; there is no rootfs disk and no busybox. Large programs
  live on a read-only ext4 the page loads in chunks (`/dev/vda`): the Rust toolchain at
  `/opt/wali/rust` (kernel argument `wali_rustdisk`), or for the Nushell course a disk with only nu
  at `/opt/wali/nu` (`wali_disk=/opt/wali/nu`), for the Go course Go's root with nu, gopls
  and warm caches at `/usr/local/go` (with `wali_overlay=` for writable caches, `wali_env=`,
  and `wali_lsp=` for gopls on a second console). init runs that disk's `bin/nu`. Files in the
  initramfs stay in the guest's RAM for good (the root is a ramfs: no MMU, so no tmpfs limits);
  a disk's file pages can be dropped and read again.
- `src/extension.ts`: the seam between tombl's worker and the code here.
- `src/wali/bridge.ts`: the WALI imports: syscall translation (numbers,
  legacy x86-64 syscalls to their `*at` forms, 64-bit arguments as register
  pairs, struct layouts), start-up helpers, clone and threads, signals.
- `src/wali/memory.ts`: the process address space (mmap and friends): the
  guest kernel does not manage wasm user memory.
- `src/wali/wasi.ts`: WASI preview 1 on the kernel's system calls, for Go's
  `GOOS=wasip1` programs (the Go course): a module that imports
  `wasi_snapshot_preview1` and a shared `env.memory` runs as a process like a
  WALI one. WASI's descriptors are the kernel's, `/` is preopened, and the
  shim's scratch space is the module's first MiB (the Go port links its
  data above it). The `gowali` imports add what WASI lacks and the go
  command needs: starting programs (a vfork-style clone whose child, a JS
  closure, sets up descriptors and runs execve), wait4, kill, pipe, dup,
  chmod, umask, flock, and opening with a mode. The Go side is a patch to
  Go's release (the course repo's `image/go-wali.patch`).
- `src/lowland-args.ts`: `linux.get_args_length` / `linux.get_args`, the
  argument imports of the older Lowland user ABI that low.land's busybox used.
  The busybox-free `?root=clean` no longer needs it.

## Changes to tombl's files

`tombl/kernel/src/worker.ts`:
- imports `user_extension` from `src/extension.ts`;
- `create_instance`: the syscall wrapper is a named function, passed to
  `user_extension(...)`, whose import namespaces are merged into the user
  instance's imports (`linux` merged, others added);
- `switch_entry`: a clone child's entry may come from the extension (WALI
  `__wasm_thread_spawn` start functions take `(tid, arg)`);
- `call_siginfo_handler`: the extension may deliver SA_SIGINFO signals
  itself (WALI handlers take the LP64 siginfo layout; no trampoline);
- `create_instance` makes the instance lazily (`get_instance`): a clone child
  that shares its parent's memory and runs a JS entry (a WASI spawn) never
  instantiates the module, whose active data segments would otherwise be
  written over the parent's memory.

`tombl/kernel/src/virtio/console.ts`:
- `consoleDevice(input, output, { outputFirst: false })`: input flows as soon
  as the guest offers buffers, instead of after the guest's first output (a
  language server on `/dev/hvc1` speaks only when spoken to).

`tombl/kernel/src/wasm.ts`:
- `user_module_imports_supported` also accepts imports for which
  `extra_user_import_supported` (src/extension.ts) is true;
- `memory_bytes` refreshes a shared memory's view once with `grow(0)` when
  the requested range lies past it: a WALI thread may have grown the memory
  from another worker.

`tombl/linux-guest/src/network.ts`:
- imports `wait_for_agent` / `GuestAgent` from `src/net/no-agent.ts` instead of
  `./agent.ts` (the course guest has no agent);
- adds `attachEthernet(network)`, which attaches a NIC without an agent.

## Network (`?net=clean`)

    node relay/wisp-relay.mjs --port 8093      # ws://127.0.0.1:8093/

Page side: `cleanNetwork({ relay })` puts tombl's TCP/IP stack on the
guest's NIC (guest 192.0.2.2/24, gateway and DNS 192.0.2.1). Each outbound
guest TCP session becomes one stream on the Wisp relay (Wisp v1 over one
WebSocket). DNS is answered in the page. An A query gets a fake address from
198.18.0.0/15, and the page remembers the name. A connection to that address
sends the name in Wisp CONNECT, so the relay resolves it. Other query types
get an empty NOERROR answer. Wisp v1 has no half-close, so a FIN from the
guest leaves the stream open until the remote side closes it.

Relay: TCP only; ports 443 and 80; the hostname must be on the allowlist
(`--allow`, default crates.io, index.crates.io, static.crates.io, github.com,
codeload.github.com, objects.githubusercontent.com, raw.githubusercontent.com).
IP literals are refused with 0x48. A name that resolves to a loopback,
private, link-local, CGNAT, documentation, multicast or reserved address is
also refused with 0x48. The socket connects to the vetted address. A port
other than 80 or 443, or a UDP stream, is refused with 0x41; a failed lookup
gets 0x42. The relay writes one log line per stream. The WebSocket server is
a small RFC 6455 implementation on node:http, with no dependencies.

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

### `?root=clean` until 2026-12-13 (guest/init.c PID 1, tombl's erofs rootfs with busybox, overlay)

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

### `?root=clean&net=clean` vs `?root=clean` (old network), seconds, run 1 / run 2

| command | net=clean | old network |
|---|---|---|
| `http get https://index.crates.io/config.json` | 0.4 / 0.8 | 1.0 / 0.8 |
| pmdemo `cargo build` (fresh: downloads serde etc.) | 48.8 / 50.9 | 51.9 / 53.7 |
| `cargo new hello; cargo add rand; cargo build` | 16.8 / 18.3 | 20.7 / 20.2 |
| `cargo add --git https://github.com/dtolnay/itoa itoa; cargo build` | 4.7 / 5.6 | 6.3 / 5.9 |
| `http get https://example.com` | fails (I/O error; relay 0x48) | 200 OK |

With `?root=clean&net=clean`, the page requests only localhost:8092, and it
opens one WebSocket, to ws://localhost:8093/. It does not fetch
wisp-slirp.mjs or wisp-transport.js.

### `?root=clean` without busybox (2026-12-14)

The initramfs is now the root. `guest/init.c` mounts /dev, /proc, /sys,
devpts and /dev/shm, writes resolv.conf, the hostname, passwd and group,
brings lo up, mounts the toolchain (/dev/vda), sets the console as the
controlling terminal with the page's size, and starts nu with
`posix_spawn`. A WALI process has no `fork`. When nu exits, init starts it
again. `setup.nu` does the rest: the cargo config and the demo project.
The clock needs nothing, because the kernel already has the host's time.
`rust-lld`, which used to be a shell script, is now `guest/rust-lld.c`.

| command | s |
|---|---|
| prompt (`?net=clean`, and `?net=0`: no more `ip=` without a NIC) | 1.1 |
| pmdemo `cargo run` (fresh build, vendored) | 33.9 |
| `cargo new`, `cargo add rand`, `cargo run` (vendored) | 12.3 |
| `cargo clippy -q` / `cargo test -q` | 6.9 / 1.7 |
| `?crates=net`: `cargo add rand` + build / `http get` index.crates.io | 13.9 / 0.4 |

There are no external tools besides the toolchain, so `^grep` and `^sh` are
gone; nu has the builtins for the lessons.

## Licence

Our code, outside `tombl/`, is MIT (`LICENSE`). `tombl/` is tombl/distro's
code, also MIT, with its own licence files.

SOURCES.md lists every file the course page serves, with its licence and its
exact source. The only GPL part is the kernel.
