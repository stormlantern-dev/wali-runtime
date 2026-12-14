# What the course page serves, and where its source is

The Rust course page loads only the files below (in the course site they sit
under `vendor/wali-runtime-<hash>/`, `distros/` and `rustdisk/`). For each
one, this lists its licence and the exact source it was built from. Anything
under the GPL needs that source available next to the binary. That is the
**GPL** column.

| Served file | What | Licence | Source | GPL |
|---|---|---|---|---|
| `dist/index.js`, `dist/worker.js` | this repo (bridge, network, extension) + tombl's `@lowland/kernel`, `@lowland/bytes`, `linux-guest/network.ts` | MIT (ours: `LICENSE`; tombl's: `tombl/*/LICENSE`) | this repo; tombl/distro `7627e66` | – |
| `vmlinux.wasm` | Linux 7.1 for wasm | GPL-2.0 WITH Linux-syscall-note | github.com/kilian-ai/linux, branch `wasm-linuxontab-7.1`, commit `f11cdab81c6436625f8be5e9dc0f70c7215fd04c`, unmodified, mirrored at github.com/stormlantern-dev/linux-wasm (tag `wali-kernel-f11cdab8`); built by us with `tools/kernel/build.sh` (`make LLVM=1 linuxontab_defconfig vmlinux.wasm`, Debian trixie's clang 19.1.7). The binary carries this pointer in its `.wali.source` section | **yes** |
| the initramfs | the whole root filesystem: `guest/init` (ours, PID 1), `setup.nu`; course files; `/opt/wali/vendor` (lesson crates); `etc/ca-certificates.crt`; `bin/lld` | ours: MIT; crates: MIT / Apache-2.0 / Unicode-3.0 / Zlib (none copyleft); CA bundle: MPL-2.0 (Mozilla's, unmodified); lld: Apache-2.0 WITH LLVM-exception | this repo; crates.io (versions in the vendor dir's `.cargo-checksum.json`); LLVM from the rust-src tarball below | – |
| `rustdisk/` | rustc, cargo, clippy, rustfmt, rust-analyzer, Rust std for wasm32-wali, nu, `rust-lld` (ours: `guest/rust-lld.c`) | Rust: MIT OR Apache-2.0, LLVM: Apache-2.0 WITH LLVM-exception; nushell: MIT | rustc nightly 2026-12-11 (`cb1dc3302`), the official `rustc-nightly-src` tarball (with LLVM and every vendored crate), plus the patches in github.com/stormlantern-dev/wali-toolchain; nushell 0.117.0; wali-musl: github.com/dlouwers/wali-musl-libc branch `course` | – (see below) |
| `vendor/ghostty-web/` | terminal | MIT | ghostty-web 0.4.0 (github.com/coder/ghostty-web) | – |
| `fonts/` | JetBrains Mono Nerd Font | OFL-1.1 (`fonts/OFL.txt`) | nerd-fonts release | – |
| `index.html`, `main.js`, `style.css` | the course page | the course repo's licence | the course repo | – |

## Notes per part

**Linux kernel.** Since 2026-12-14 we build it ourselves from the commit
above, unchanged, with its own `linuxontab_defconfig`, in a container
(`tools/kernel/`: Debian trixie, clang/lld 19.1.7, wabt). Compared with the
binary LinuxOnTab ships, every section has the same size and the same
types, imports, functions and names; the only difference is the version
banner (compiler and build host) and the data addresses that shift with
it. The build is reproducible (`KBUILD_BUILD_TIMESTAMP` fixed). The source is mirrored at
github.com/stormlantern-dev/linux-wasm, tag `wali-kernel-f11cdab8`, so it
stays available whatever happens to the upstream repository.

**No rootfs, no busybox.** Since 2026-12-14 the initramfs is the root and
`guest/init` sets the machine up itself, so the guest has no GPL userland.
The kernel is the only GPL part the page serves. (Until then it used
low.land's image with busybox, whose exact source could not be pinned.)

**Toolchain.** No GPL code is linked in. cargo includes libgit2, which is
GPL-2.0 with the linking exception and may be distributed as a binary. It
also includes curl, OpenSSL 3.6.3 (Apache-2.0), nghttp2 (MIT) and zlib.
The crates are mostly MIT/Apache. A few are MPL-2.0, whose source is in the
rustc-nightly-src tarball and on crates.io; the MPL needs no more than
saying where:
- in rustc, cargo, rust-analyzer and rustfmt: colored, option-ext, im-rc,
  bitmaps, sized-chunks;
- in nu: colored, cssparser, cssparser-macros, dtoa-short, nucleo-matcher,
  option-ext, selectors.

nu also has a few crates under CDLA-Permissive-2.0 (webpki-roots) and
CC-PDDC (pwd). `tools/crate-licenses.py` in
github.com/stormlantern-dev/wali-toolchain lists all of this from each
Cargo.lock.

**Not used by the course**: the guest network (`src/net/`, in `dist/` but
never started) and the Wisp relay (`relay/`). The course runs without a
network, with the lesson crates vendored.
