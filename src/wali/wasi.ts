// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// WASI preview 1 on the guest kernel: runs wasip1 programs (Go's
// GOOS=wasip1 GOARCH=wasm, built by the wali port of the Go toolchain) as
// ordinary processes of the wasm Linux kernel, beside WALI programs.
//
// A program of this kind imports its memory, shared (`env.memory`; the
// port's linker does that), so the kernel's clone with CLONE_VM can share
// it, and keeps [SCRATCH_BASE, SCRATCH_END) free: there this layer puts the
// structs and strings it passes to the kernel. WASI file descriptors are
// the kernel's own. The one preopened directory is "/", a kernel fd opened
// at start-up (close-on-exec), so every path is resolved by the kernel.
//
// What WASI preview 1 lacks (processes, pipes, file modes) comes from the
// "gowali" imports, which the Go port's syscall package uses
// (syscall/wali_wasip1.go in the port). Errors are WASI errno values.
//
// Sources: the WASI preview 1 specification (WebAssembly/WASI,
// legacy/preview1/witx), the Linux UAPI headers (asm-generic), Go's
// syscall/fs_wasip1.go and runtime/netpoll_wasip1.go for what the programs
// expect.

import type { UserExtension, UserExtensionHost } from "../extension.ts";

const NR = {
  getcwd: 17, dup3: 24, fcntl64: 25, ioctl: 29, mkdirat: 34, unlinkat: 35, symlinkat: 36, linkat: 37,
  ftruncate64: 46, flock: 32, faccessat: 48, chdir: 49, fchmodat: 53, fchmod: 52, openat: 56, close: 57, pipe2: 59,
  getdents64: 61, llseek: 62, read: 63, write: 64, readv: 65, writev: 66, pread64: 67, pwrite64: 68,
  readlinkat: 78, fsync: 82, fdatasync: 83, exit: 93, exit_group: 94, waitid: 95, sched_yield: 124,
  kill: 129, setpgid: 154, setsid: 157, umask: 166, getpid: 172, getppid: 173, shutdown: 210, clone: 220,
  execve: 221, accept4: 242, wasm_get_args: 245, wait4: 260, renameat2: 276, getrandom: 278, statx: 291,
  clock_gettime64: 403, clock_nanosleep_time64: 407, utimensat_time64: 412, ppoll_time64: 414,
} as const;

const AT_FDCWD = -100;
const AT_SYMLINK_NOFOLLOW = 0x100, AT_REMOVEDIR = 0x200, AT_SYMLINK_FOLLOW = 0x400, AT_EMPTY_PATH = 0x1000;
const O_WRONLY = 0o1, O_RDWR = 0o2, O_CREAT = 0o100, O_EXCL = 0o200, O_TRUNC = 0o1000, O_APPEND = 0o2000;
const O_NONBLOCK = 0o4000, O_DSYNC = 0o10000, O_LARGEFILE = 0o100000, O_DIRECTORY = 0o200000;
const O_NOFOLLOW = 0o400000, O_CLOEXEC = 0o2000000, O_SYNC = 0o4010000, O_PATH = 0o10000000;
const F_DUPFD_CLOEXEC = 1030, F_GETFD = 1, F_SETFD = 2, F_GETFL = 3, F_SETFL = 4;
const CLONE_VM = 0x100, CLONE_VFORK = 0x4000, SIGCHLD = 17;
const WNOHANG = 1, WEXITED = 4, WNOWAIT = 0x1000000, P_PID = 1;
const STATX_BASIC_STATS = 0x7ff;
const POLLIN = 1, POLLOUT = 4, POLLERR = 8, POLLHUP = 0x10, POLLNVAL = 0x20;

/** The scratch region the Go port's linker leaves free (data starts at 1 MiB). */
const SCRATCH_BASE = 4096;
const SCRATCH_END = 1 << 20;

/** Marks a clone entry that is this layer's spawn child (not a table index). */
const SPAWN_ENTRY = 0x7ffffff0;

// Linux errno -> WASI errno.
const ERRNO: Record<number, number> = {
  1: 63, 2: 44, 3: 71, 4: 27, 5: 29, 6: 60, 7: 1, 8: 45, 9: 8, 10: 12, 11: 6, 12: 48, 13: 2, 14: 21,
  16: 10, 17: 20, 18: 75, 19: 43, 20: 54, 21: 31, 22: 28, 23: 41, 24: 33, 25: 59, 26: 74, 27: 22,
  28: 51, 29: 70, 30: 69, 31: 34, 32: 64, 33: 18, 34: 68, 35: 16, 36: 37, 37: 46, 38: 52, 39: 55,
  40: 32, 42: 49, 43: 24, 67: 47, 71: 65, 72: 36, 74: 9, 75: 61, 84: 25, 88: 57, 89: 17, 90: 35,
  91: 67, 92: 50, 93: 66, 95: 58, 97: 5, 98: 3, 99: 4, 100: 38, 101: 40, 102: 39, 103: 13, 104: 15,
  105: 42, 106: 30, 107: 53, 110: 73, 111: 14, 113: 23, 114: 7, 115: 26, 116: 72, 122: 19, 125: 11,
  130: 62, 131: 56,
};
const werr = (linux: number): number => ERRNO[linux] ?? 29; /* EIO */

// WASI file types.
const FT = { unknown: 0, block: 1, char: 2, dir: 3, regular: 4, sock_dgram: 5, sock_stream: 6, symlink: 7 };
const ft_of_mode = (mode: number): number => {
  switch (mode & 0o170000) {
    case 0o040000: return FT.dir;
    case 0o100000: return FT.regular;
    case 0o120000: return FT.symlink;
    case 0o020000: return FT.char;
    case 0o060000: return FT.block;
    case 0o140000: return FT.sock_stream;
    default: return FT.unknown; // FIFOs: WASI has no type for them
  }
};
const ft_of_dtype = (t: number): number =>
  t === 4 ? FT.dir : t === 8 ? FT.regular : t === 10 ? FT.symlink : t === 2 ? FT.char : t === 6 ? FT.block : t === 12 ? FT.sock_stream : FT.unknown;

const RIGHTS_ALL = 0x1fffffffn;
const RIGHT_FD_READ = 1n << 1n, RIGHT_FD_WRITE = 1n << 6n;

export function is_wasi_module(module: WebAssembly.Module): boolean {
  return WebAssembly.Module.imports(module).some((i) => i.module === "wasi_snapshot_preview1" || i.module === "gowali");
}

const wasi_names = new Set<string>();
const gowali_names = new Set<string>();

export function wasi_import_supported(module: string, name: string, kind: string): boolean {
  if (kind !== "function") return false;
  if (module === "wasi_snapshot_preview1") return wasi_names.has(name);
  if (module === "gowali") return gowali_names.has(name);
  return false;
}

type Fn = (...args: any[]) => any;

export function wasi_process(host: UserExtensionHost): UserExtension {
  const { memory } = host.context;
  const kernel = host.kernel.exports;
  const K = (nr: number, a = 0, b = 0, c = 0, d = 0, e = 0, f = 0): number =>
    host.syscall(nr, a | 0, b | 0, c | 0, d | 0, e | 0, f | 0);
  const E = (r: number): number => (r < 0 ? werr(-r) : 0);

  // --- memory access ---------------------------------------------------------
  let buf: ArrayBufferLike | null = null;
  let u8 = new Uint8Array(0);
  let dv = new DataView(new ArrayBuffer(0));
  const mem = (end = 0) => {
    let b = memory.buffer;
    if (end > b.byteLength) {
      memory.grow(0);
      b = memory.buffer;
    }
    if (b !== buf) {
      buf = b;
      u8 = new Uint8Array(b);
      dv = new DataView(b);
    }
  };
  const p = (x: number) => x >>> 0;
  const ld8 = (a: number) => (mem(p(a) + 1), u8[p(a)]!);
  const ld16 = (a: number) => (mem(p(a) + 2), dv.getUint16(p(a), true));
  const ld32 = (a: number) => (mem(p(a) + 4), dv.getInt32(p(a), true));
  const ldu32 = (a: number) => (mem(p(a) + 4), dv.getUint32(p(a), true));
  const ld64 = (a: number) => (mem(p(a) + 8), dv.getBigInt64(p(a), true));
  const ldu64 = (a: number) => (mem(p(a) + 8), dv.getBigUint64(p(a), true));
  const st8 = (a: number, v: number) => (mem(p(a) + 1), (u8[p(a)] = v));
  const st16 = (a: number, v: number) => (mem(p(a) + 2), dv.setUint16(p(a), v, true));
  const st32 = (a: number, v: number) => (mem(p(a) + 4), dv.setUint32(p(a), v >>> 0, true));
  const st64 = (a: number, v: bigint) => (mem(p(a) + 8), dv.setBigUint64(p(a), BigInt.asUintN(64, v), true));
  const zero = (a: number, n: number) => (mem(p(a) + n), u8.fill(0, p(a), p(a) + n));
  const copy = (to: number, from: number, n: number) => (mem(Math.max(p(to), p(from)) + n), u8.copyWithin(p(to), p(from), p(from) + n));
  const put = (a: number, b: Uint8Array) => (mem(p(a) + b.length), u8.set(b, p(a)));
  const bytes = (a: number, n: number) => (mem(p(a) + n), u8.slice(p(a), p(a) + n));
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const lo = (x: bigint) => Number(BigInt.asUintN(32, x)) | 0;
  const hi = (x: bigint) => Number(BigInt.asIntN(32, x >> 32n));

  // --- scratch: a stack in [SCRATCH_BASE, SCRATCH_END) -------------------------
  let top = SCRATCH_BASE;
  const salloc = (n: number): number => {
    const a = top;
    top = (top + n + 15) & ~15;
    if (top > SCRATCH_END) throw new Error("wasi: scratch space exhausted");
    return a;
  };
  const scoped = <T>(f: () => T): T => {
    const mark = top;
    try {
      return f();
    } finally {
      top = mark;
    }
  };
  /** A path (ptr, len) from the program, NUL-terminated in scratch. */
  const pathz = (ptr: number, len: number): number => {
    const a = salloc(p(len) + 1);
    copy(a, ptr, p(len));
    st8(a + p(len), 0);
    return a;
  };
  const strz = (s: string): number => {
    const b = enc.encode(s);
    const a = salloc(b.length + 1);
    put(a, b);
    st8(a + b.length, 0);
    return a;
  };

  // --- the preopened root ----------------------------------------------------
  let root = -1;
  const root_fd = (): number => {
    if (root < 0) {
      root = scoped(() => K(NR.openat, AT_FDCWD, strz("/"), O_PATH | O_DIRECTORY | O_CLOEXEC, 0));
    }
    return root;
  };

  // --- arguments and environment ----------------------------------------------
  let argv: Uint8Array[] | null = null;
  let envp: Uint8Array[] = [];
  const load_args = () => {
    if (argv) return;
    argv = [];
    scoped(() => {
      const size = SCRATCH_END - top - 64;
      const at = salloc(size);
      if (K(NR.wasm_get_args, at, size) < 0) return;
      // struct { int len, envc, argc; char **argv, **envp; char data[]; }
      const envc = ld32(at + 4), argc = ld32(at + 8);
      const av = ldu32(at + 12), ev = ldu32(at + 16);
      const cs = (a: number) => {
        mem();
        let e = p(a);
        while (e < u8.length && u8[e] !== 0) e++;
        return u8.slice(p(a), e);
      };
      argv = Array.from({ length: argc }, (_, i) => cs(ldu32(av + 4 * i)));
      envp = Array.from({ length: envc }, (_, i) => cs(ldu32(ev + 4 * i)));
    });
  };
  const sizes = (list: Uint8Array[], count: number, size: number) => {
    st32(count, list.length);
    st32(size, list.reduce((n, s) => n + s.length + 1, 0));
    return 0;
  };
  const fill = (list: Uint8Array[], ptrs: number, data: number) => {
    let at = p(data);
    list.forEach((s, i) => {
      st32(ptrs + 4 * i, at);
      put(at, s);
      st8(at + s.length, 0);
      at += s.length + 1;
    });
    return 0;
  };

  // --- stat ---------------------------------------------------------------------
  const statx = (dirfd: number, path: number, flags: number): number | { err: number } => {
    const sx = salloc(256);
    const r = K(NR.statx, dirfd, path, flags, STATX_BASIC_STATS, sx);
    return r < 0 ? { err: r } : sx;
  };
  const ts_of = (a: number) => BigInt(ld64(a)) * 1000000000n + BigInt(ldu32(a + 8));
  const filestat_out = (sx: number, out: number) => {
    zero(out, 64);
    const dev = (BigInt(ldu32(sx + 136)) << 32n) | BigInt(ldu32(sx + 140));
    st64(out, dev);
    st64(out + 8, ldu64(sx + 32));
    st8(out + 16, ft_of_mode(ld16(sx + 28)));
    // The mode, in the padding after the file type, marked by the top bit:
    // the Go port's syscall package reads it (WASI has no permissions).
    st32(out + 20, 0x80000000 | (ld16(sx + 28) & 0o7777));
    st64(out + 24, BigInt(ldu32(sx + 16)));
    st64(out + 32, ldu64(sx + 40));
    st64(out + 40, ts_of(sx + 64));
    st64(out + 48, ts_of(sx + 112));
    st64(out + 56, ts_of(sx + 96));
  };
  const fd_stat = (fd: number, out: number): number =>
    scoped(() => {
      const r = statx(fd, strz(""), AT_EMPTY_PATH);
      if (typeof r !== "number") return E(r.err);
      filestat_out(r, out);
      return 0;
    });

  // utimensat's timespec pair from WASI's (time, flags): ATIM 1, ATIM_NOW 2, MTIM 4, MTIM_NOW 8.
  const UTIME_NOW = (1 << 30) - 1, UTIME_OMIT = (1 << 30) - 2;
  const times = (atim: bigint, mtim: bigint, flags: number): number => {
    const ts = salloc(32);
    const set = (at: number, t: bigint, given: number, now: number) => {
      if (flags & now) { st64(at, 0n); st64(at + 8, BigInt(UTIME_NOW)); }
      else if (flags & given) { st64(at, t / 1000000000n); st64(at + 8, t % 1000000000n); }
      else { st64(at, 0n); st64(at + 8, BigInt(UTIME_OMIT)); }
    };
    set(ts, atim, 1, 2);
    set(ts + 16, mtim, 4, 8);
    return ts;
  };

  // --- directories: fd_readdir --------------------------------------------------
  // Entries are read whole when a listing starts (cookie 0), and served by
  // index: cookie n means "after the n-th entry".
  interface Entry { ino: bigint; type: number; name: Uint8Array }
  const listings = new Map<number, Entry[]>();
  const read_dir = (fd: number): Entry[] | number =>
    scoped(() => {
      const r0 = K(NR.llseek, fd, 0, 0, salloc(8), 0);
      if (r0 < 0) return r0;
      const out: Entry[] = [];
      const size = 32768;
      const b = salloc(size);
      for (;;) {
        const n = K(NR.getdents64, fd, b, size);
        if (n < 0) return n;
        if (n === 0) break;
        for (let o = 0; o < n; ) {
          const reclen = ld16(b + o + 16);
          const type = ld8(b + o + 18);
          let e = b + o + 19;
          mem();
          while (u8[e] !== 0) e++;
          out.push({ ino: ldu64(b + o), type: ft_of_dtype(type), name: bytes(b + o + 19, e - (b + o + 19)) });
          o += reclen;
        }
      }
      return out;
    });

  // --- poll_oneoff -----------------------------------------------------------------
  const poll_oneoff = (inp: number, out: number, nsubs: number, nevents: number): number =>
    scoped(() => {
      const n = p(nsubs);
      if (n === 0) return 28;
      interface Sub { ud: bigint; tag: number; fd: number; deadline: bigint; clock: number }
      const subs: Sub[] = [];
      let timeout: bigint | null = null;
      const now = (clock: number) =>
        scoped(() => {
          const ts = salloc(16);
          K(NR.clock_gettime64, clock, ts);
          return ts_of(ts);
        });
      for (let i = 0; i < n; i++) {
        const s = inp + 48 * i;
        const tag = ld8(s + 8);
        const sub: Sub = { ud: ldu64(s), tag, fd: ld32(s + 16), deadline: 0n, clock: 0 };
        if (tag === 0) {
          const id = ldu32(s + 16), t = ldu64(s + 24), abs = ld16(s + 40) & 1;
          const rel = abs ? t - now(id) : t;
          sub.clock = id;
          sub.deadline = rel < 0n ? 0n : rel;
          if (timeout === null || sub.deadline < timeout) timeout = sub.deadline;
        }
        subs.push(sub);
      }
      const fdsubs = subs.filter((s) => s.tag !== 0);
      const pfds = salloc(8 * Math.max(1, fdsubs.length));
      fdsubs.forEach((s, i) => {
        st32(pfds + 8 * i, s.fd);
        st16(pfds + 8 * i + 4, s.tag === 1 ? POLLIN : POLLOUT);
        st16(pfds + 8 * i + 6, 0);
      });
      let ts = 0;
      if (timeout !== null) {
        ts = salloc(16);
        st64(ts, timeout / 1000000000n);
        st64(ts + 8, timeout % 1000000000n);
      }
      const r = K(NR.ppoll_time64, pfds, fdsubs.length, ts, 0, 8);
      if (r < 0) return E(r);
      let k = 0;
      const ev = (ud: bigint, err: number, type: number, flags = 0) => {
        const e = out + 32 * k++;
        zero(e, 32);
        st64(e, ud);
        st16(e + 8, err);
        st8(e + 10, type);
        st64(e + 16, 1n);
        st16(e + 24, flags);
      };
      fdsubs.forEach((s, i) => {
        const re = ld16(pfds + 8 * i + 6);
        if (!re) return;
        if (re & POLLNVAL) ev(s.ud, 8, s.tag);
        else ev(s.ud, 0, s.tag, re & POLLHUP ? 1 : 0);
        void POLLERR;
      });
      if (r === 0 || k === 0) for (const s of subs) if (s.tag === 0 && s.deadline === timeout) ev(s.ud, 0, 0);
      st32(nevents, k);
      return 0;
    });

  // --- spawn ----------------------------------------------------------------------
  // The descriptor (u32 words, written by the program, syscall/wali_wasip1.go):
  //   0 path, 1 argv, 2 envp (NUL-terminated pointer arrays), 3 dir,
  //   4 nfds, 5 fds (int32: child fd i <- fds[i], -1 closed), 6 flags
  //   (1 setsid, 2 setpgid), 7 pgid, 8 err (the child's Linux errno, if it
  //   did not get to run the program).
  // The child is a vfork-style clone sharing this memory; its entry is the
  // host code below, so it never instantiates the program.
  const spawn_child = (d: number) => {
    const fail = (r: number) => {
      st32(d + 32, -r);
      K(NR.exit, 127);
    };
    const nfds = ldu32(d + 16), fdp = ldu32(d + 20), flags = ldu32(d + 24);
    const fds = Array.from({ length: nfds }, (_, i) => ld32(fdp + 4 * i));
    // Pass 1: move fds that pass 2 would overwrite above the range.
    for (let i = 0; i < nfds; i++) {
      const f = fds[i]!;
      if (f >= 0 && f < i) {
        const r = K(NR.fcntl64, f, F_DUPFD_CLOEXEC, nfds);
        if (r < 0) return fail(r);
        fds[i] = r;
      }
    }
    // Pass 2: the child's fds 0..nfds-1.
    for (let i = 0; i < nfds; i++) {
      const f = fds[i]!;
      if (f < 0) K(NR.close, i);
      else if (f === i) {
        const r = K(NR.fcntl64, i, F_SETFD, 0);
        if (r < 0) return fail(r);
      } else {
        const r = K(NR.dup3, f, i, 0);
        if (r < 0) return fail(r);
      }
    }
    if (flags & 1) {
      const r = K(NR.setsid);
      if (r < 0) return fail(r);
    }
    if (flags & 2) {
      const r = K(NR.setpgid, 0, ld32(d + 28));
      if (r < 0) return fail(r);
    }
    const dir = ldu32(d + 12);
    if (dir) {
      const r = K(NR.chdir, dir);
      if (r < 0) return fail(r);
    }
    const r = K(NR.execve, ldu32(d), ldu32(d + 4), ldu32(d + 8));
    fail(r);
  };

  // --- the imports -------------------------------------------------------------------
  const wasi: Record<string, Fn> = {
    args_sizes_get: (count, size) => (load_args(), sizes(argv!, count, size)),
    args_get: (ptrs, data) => (load_args(), fill(argv!, ptrs, data)),
    environ_sizes_get: (count, size) => (load_args(), sizes(envp, count, size)),
    environ_get: (ptrs, data) => (load_args(), fill(envp, ptrs, data)),
    clock_res_get: (_id, out) => (st64(out, 1000n), 0),
    clock_time_get: (id, _precision, out) =>
      scoped(() => {
        const ts = salloc(16);
        const r = K(NR.clock_gettime64, id, ts);
        if (r < 0) return E(r);
        st64(out, ts_of(ts));
        return 0;
      }),
    fd_advise: () => 0,
    fd_allocate: () => 58,
    fd_close: (fd) => {
      listings.delete(fd);
      if (fd === root) return 8;
      return E(K(NR.close, fd));
    },
    fd_datasync: (fd) => E(K(NR.fdatasync, fd)),
    fd_sync: (fd) => E(K(NR.fsync, fd)),
    fd_fdstat_get: (fd, out) =>
      scoped(() => {
        const r = statx(fd, strz(""), AT_EMPTY_PATH);
        if (typeof r !== "number") return E(r.err);
        const fl = K(NR.fcntl64, fd, F_GETFL, 0);
        if (fl < 0) return E(fl);
        zero(out, 24);
        st8(out, ft_of_mode(ld16(r + 28)));
        let f = 0;
        if (fl & O_APPEND) f |= 1;
        if (fl & O_DSYNC) f |= 2;
        if (fl & O_NONBLOCK) f |= 4;
        if ((fl & O_SYNC) === O_SYNC) f |= 16;
        st16(out + 2, f);
        st64(out + 8, RIGHTS_ALL);
        st64(out + 16, RIGHTS_ALL);
        return 0;
      }),
    fd_fdstat_set_flags: (fd, flags) => {
      const fl = K(NR.fcntl64, fd, F_GETFL, 0);
      if (fl < 0) return E(fl);
      let nf = fl & ~(O_APPEND | O_NONBLOCK);
      if (flags & 1) nf |= O_APPEND;
      if (flags & 4) nf |= O_NONBLOCK;
      return E(K(NR.fcntl64, fd, F_SETFL, nf));
    },
    fd_fdstat_set_rights: () => 0,
    fd_filestat_get: (fd, out) => fd_stat(fd, out),
    fd_filestat_set_size: (fd, size: bigint) => E(K(NR.ftruncate64, fd, lo(size), hi(size))),
    fd_filestat_set_times: (fd, atim: bigint, mtim: bigint, flags) =>
      scoped(() => E(K(NR.utimensat_time64, fd, 0, times(atim, mtim, flags), 0))),
    fd_pread: (fd, iovs, n, off: bigint, nread) => {
      let total = 0;
      for (let i = 0; i < p(n); i++) {
        const b = ldu32(iovs + 8 * i), len = ldu32(iovs + 8 * i + 4);
        if (!len) continue;
        const o = off + BigInt(total);
        const r = K(NR.pread64, fd, b, len, lo(o), hi(o));
        if (r < 0) {
          if (total) break;
          return E(r);
        }
        total += r;
        if (r < len) break;
      }
      st32(nread, total);
      return 0;
    },
    fd_pwrite: (fd, iovs, n, off: bigint, nwritten) => {
      let total = 0;
      for (let i = 0; i < p(n); i++) {
        const b = ldu32(iovs + 8 * i), len = ldu32(iovs + 8 * i + 4);
        if (!len) continue;
        const o = off + BigInt(total);
        const r = K(NR.pwrite64, fd, b, len, lo(o), hi(o));
        if (r < 0) {
          if (total) break;
          return E(r);
        }
        total += r;
        if (r < len) break;
      }
      st32(nwritten, total);
      return 0;
    },
    fd_prestat_get: (fd, out) => {
      if (fd === root_fd() && root >= 0) {
        zero(out, 8);
        st32(out + 4, 1);
        return 0;
      }
      return K(NR.fcntl64, fd, F_GETFD, 0) < 0 ? 8 /* EBADF */ : 54 /* ENOTDIR */;
    },
    fd_prestat_dir_name: (fd, out, len) => {
      if (fd !== root) return 8;
      if (p(len) < 1) return 37;
      st8(out, 0x2f);
      return 0;
    },
    fd_read: (fd, iovs, n, nread) => {
      const r = K(NR.readv, fd, iovs, n);
      if (r < 0) return E(r);
      st32(nread, r);
      return 0;
    },
    fd_write: (fd, iovs, n, nwritten) => {
      const r = K(NR.writev, fd, iovs, n);
      if (r < 0) return E(r);
      st32(nwritten, r);
      return 0;
    },
    fd_readdir: (fd, out, len, cookie: bigint, used) => {
      let list = listings.get(fd);
      if (cookie === 0n || !list) {
        const r = read_dir(fd);
        if (typeof r === "number") return E(r);
        list = r;
        listings.set(fd, list);
      }
      let at = 0;
      const size = p(len);
      for (let i = Number(cookie); i < list.length && at < size; i++) {
        const e = list[i]!;
        const head = scoped(() => {
          const h = salloc(24);
          zero(h, 24);
          st64(h, BigInt(i + 1));
          st64(h + 8, e.ino);
          st32(h + 16, e.name.length);
          st8(h + 20, e.type);
          return bytes(h, 24);
        });
        const rec = new Uint8Array(24 + e.name.length);
        rec.set(head);
        rec.set(e.name, 24);
        const n = Math.min(rec.length, size - at);
        put(out + at, rec.subarray(0, n));
        at += n;
      }
      st32(used, at);
      return 0;
    },
    fd_renumber: (from, to) => {
      const r = K(NR.dup3, from, to, O_CLOEXEC);
      if (r < 0) return E(r);
      K(NR.close, from);
      return 0;
    },
    fd_seek: (fd, off: bigint, whence, out) =>
      scoped(() => {
        const res = salloc(8);
        const r = K(NR.llseek, fd, hi(off), lo(off), res, whence);
        if (r < 0) return E(r);
        st64(out, ldu64(res));
        return 0;
      }),
    fd_tell: (fd, out) => wasi.fd_seek!(fd, 0n, 1, out),
    path_create_directory: (fd, path, len) => scoped(() => E(K(NR.mkdirat, fd, pathz(path, len), 0o777))),
    path_filestat_get: (fd, flags, path, len, out) =>
      scoped(() => {
        const r = statx(fd, pathz(path, len), flags & 1 ? 0 : AT_SYMLINK_NOFOLLOW);
        if (typeof r !== "number") return E(r.err);
        filestat_out(r, out);
        return 0;
      }),
    path_filestat_set_times: (fd, flags, path, len, atim: bigint, mtim: bigint, fst) =>
      scoped(() => E(K(NR.utimensat_time64, fd, pathz(path, len), times(atim, mtim, fst), flags & 1 ? 0 : AT_SYMLINK_NOFOLLOW))),
    path_link: (ofd, oflags, op, ol, nfd, np, nl) =>
      scoped(() => E(K(NR.linkat, ofd, pathz(op, ol), nfd, pathz(np, nl), oflags & 1 ? AT_SYMLINK_FOLLOW : 0))),
    path_open: (fd, dirflags, path, len, oflags, base: bigint, _inh: bigint, fdflags, out) =>
      open(fd, dirflags, path, len, oflags, base, fdflags, 0o666, out),
    path_readlink: (fd, path, len, out, size, used) =>
      scoped(() => {
        const r = K(NR.readlinkat, fd, pathz(path, len), out, size);
        if (r < 0) return E(r);
        st32(used, r);
        return 0;
      }),
    path_remove_directory: (fd, path, len) => scoped(() => E(K(NR.unlinkat, fd, pathz(path, len), AT_REMOVEDIR))),
    path_rename: (ofd, op, ol, nfd, np, nl) => scoped(() => E(K(NR.renameat2, ofd, pathz(op, ol), nfd, pathz(np, nl), 0))),
    path_symlink: (op, ol, fd, np, nl) => scoped(() => E(K(NR.symlinkat, pathz(op, ol), fd, pathz(np, nl)))),
    path_unlink_file: (fd, path, len) => scoped(() => E(K(NR.unlinkat, fd, pathz(path, len), 0))),
    poll_oneoff,
    proc_exit: (code) => {
      K(NR.exit_group, code);
    },
    proc_raise: (sig) => E(K(NR.kill, K(NR.getpid), sig >= 16 ? sig + 1 : sig)),
    random_get: (b, n) => {
      let done = 0;
      while (done < p(n)) {
        const r = K(NR.getrandom, p(b) + done, p(n) - done, 0);
        if (r < 0) return E(r);
        done += r;
      }
      return 0;
    },
    sched_yield: () => E(K(NR.sched_yield)),
    sock_accept: (fd, flags, out) => {
      const r = K(NR.accept4, fd, 0, 0, O_CLOEXEC | (flags & 4 ? O_NONBLOCK : 0));
      if (r < 0) return E(r);
      st32(out, r);
      return 0;
    },
    sock_recv: () => 52,
    sock_send: () => 52,
    sock_shutdown: (fd, how) => E(K(NR.shutdown, fd, how === 1 ? 0 : how === 2 ? 1 : 2)),
  };

  function open(fd: number, dirflags: number, path: number, len: number, oflags: number, base: bigint, fdflags: number, mode: number, out: number): number {
    return scoped(() => {
      let flags = O_CLOEXEC | O_LARGEFILE;
      const r = (base & RIGHT_FD_READ) !== 0n, w = (base & RIGHT_FD_WRITE) !== 0n;
      if (w) flags |= r ? O_RDWR : O_WRONLY;
      if (oflags & 1) flags |= O_CREAT;
      if (oflags & 2) flags |= O_DIRECTORY;
      if (oflags & 4) flags |= O_EXCL;
      if (oflags & 8) flags |= O_TRUNC;
      if (fdflags & 1) flags |= O_APPEND;
      if (fdflags & 2) flags |= O_DSYNC;
      if (fdflags & 4) flags |= O_NONBLOCK;
      if (fdflags & 16) flags |= O_SYNC;
      if (!(dirflags & 1)) flags |= O_NOFOLLOW;
      const res = K(NR.openat, fd, pathz(path, len), flags, mode);
      if (res < 0) return E(res);
      st32(out, res);
      return 0;
    });
  }

  const neg = (r: number) => (r < 0 ? -werr(-r) : r);
  const gowali: Record<string, Fn> = {
    spawn: (d) => {
      st32(d + 32, 0);
      const pid = K(NR.clone, SPAWN_ENTRY, d, CLONE_VM | CLONE_VFORK | SIGCHLD, 0, 0, 0);
      if (pid < 0) return neg(pid);
      const err = ldu32(d + 32);
      if (err) {
        scoped(() => K(NR.wait4, pid, salloc(4), 0, 0));
        return -werr(err);
      }
      return pid;
    },
    wait4: (pid, status, options) => {
      if (options & WNOWAIT) {
        return scoped(() => {
          const info = salloc(128);
          zero(info, 128);
          const r = K(NR.waitid, P_PID, pid, info, WEXITED | WNOWAIT | (options & WNOHANG), 0);
          if (r < 0) return neg(r);
          return ld32(info + 12); // si_pid; 0 when no child has changed state
        });
      }
      return neg(K(NR.wait4, pid, status, options, 0));
    },
    kill: (pid, sig) => E(K(NR.kill, pid, sig >= 16 ? sig + 1 : sig)),
    pipe: (fds) => E(K(NR.pipe2, fds, O_CLOEXEC)),
    getpid: () => K(NR.getpid),
    getppid: () => K(NR.getppid),
    path_open: (fd, dirflags, path, len, oflags, base: bigint, _inh: bigint, fdflags, mode, out) =>
      open(fd, dirflags, path, len, oflags, base, fdflags, mode & 0o7777, out),
    chmod: (fd, path, len, mode) => scoped(() => E(K(NR.fchmodat, fd, pathz(path, len), mode))),
    fchmod: (fd, mode) => E(K(NR.fchmod, fd, mode)),
    access: (fd, path, len, mode) => scoped(() => E(K(NR.faccessat, fd, pathz(path, len), mode))),
    umask: (m) => K(NR.umask, m),
    flock: (fd, how) => E(K(NR.flock, fd, how)),
    dup: (fd) => neg(K(NR.fcntl64, fd, F_DUPFD_CLOEXEC, 0)),
    dup2: (fd, nfd) => (fd === nfd ? E(Math.min(0, K(NR.fcntl64, fd, F_GETFD, 0))) : E(K(NR.dup3, fd, nfd, O_CLOEXEC))),
  };
  void kernel;
  void POLLERR;

  return {
    imports: { wasi_snapshot_preview1: wasi, gowali },
    entry(fn, arg) {
      if (fn !== SPAWN_ENTRY) return undefined;
      return () => spawn_child(arg);
    },
  };
}

for (const n of [
  "args_sizes_get", "args_get", "environ_sizes_get", "environ_get", "clock_res_get", "clock_time_get",
  "fd_advise", "fd_allocate", "fd_close", "fd_datasync", "fd_sync", "fd_fdstat_get", "fd_fdstat_set_flags",
  "fd_fdstat_set_rights", "fd_filestat_get", "fd_filestat_set_size", "fd_filestat_set_times", "fd_pread",
  "fd_pwrite", "fd_prestat_get", "fd_prestat_dir_name", "fd_read", "fd_write", "fd_readdir", "fd_renumber",
  "fd_seek", "fd_tell", "path_create_directory", "path_filestat_get", "path_filestat_set_times", "path_link",
  "path_open", "path_readlink", "path_remove_directory", "path_rename", "path_symlink", "path_unlink_file",
  "poll_oneoff", "proc_exit", "proc_raise", "random_get", "sched_yield", "sock_accept", "sock_recv",
  "sock_send", "sock_shutdown",
]) wasi_names.add(n);
for (const n of ["spawn", "wait4", "kill", "pipe", "getpid", "getppid", "path_open", "chmod", "fchmod", "access", "umask", "dup", "dup2", "flock"])
  gowali_names.add(n);
