// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// A WALI bridge: runs wasm32 programs built for the WebAssembly Linux
// Interface (Rust's wasm32-wali-linux-musl target, wali-musl) as ordinary
// user processes of the wasm Linux kernel that tombl's runtime boots.
//
// A WALI module imports one function per Linux syscall from the "wali"
// namespace, named after the x86-64 syscall ("SYS_openat"), with x86-64
// argument conventions and LP64 struct layouts in which pointers and size_t
// stay 32-bit (wali-musl's arch/wasm32). The guest kernel is a 32-bit
// asm-generic Linux, reached through the worker's syscall entry with
// 32-bit arguments. This file translates: syscall numbers, legacy
// x86-64-only syscalls to their *at forms, 64-bit arguments to register
// pairs, and the structs whose layout differs.
//
// What the kernel does not do for a wasm user program, the bridge does:
// the address space (mmap, munmap, mremap, brk; see memory.ts), the start-up
// helpers (__init, argv, the environment file), threads (__wasm_thread_spawn)
// and clone entry points.
//
// Sources: the WALI specification (github.com/arjunr2/WALI, spec/),
// wali-musl (arch/wasm32, src/thread, src/startup), the Linux UAPI headers
// (asm-generic unistd.h, stat.h, statfs.h, signal.h, eventpoll.h, socket.h),
// tombl's musl port and runtime for the guest side of the ABI.

import type { UserExtension, UserExtensionHost } from "../extension.ts";
import { AddressSpace, PAGE, align_up } from "./memory.ts";

// ---------------------------------------------------------------------------
// Guest kernel ABI: asm-generic syscall numbers (32-bit, with time64).

const NR = {
  getcwd: 17, eventfd2: 19, epoll_create1: 20, epoll_ctl: 21, epoll_pwait: 22, dup: 23, dup3: 24,
  fcntl64: 25, inotify_init1: 26, inotify_add_watch: 27, inotify_rm_watch: 28, ioctl: 29, flock: 32,
  mknodat: 33, umount2: 39, mount: 40, pivot_root: 41, mkdirat: 34, unlinkat: 35, symlinkat: 36, linkat: 37, statfs64: 43, fstatfs64: 44,
  ftruncate64: 46, faccessat: 48, chdir: 49, fchdir: 50, chroot: 51, fchmod: 52, fchmodat: 53,
  fchownat: 54, fchown: 55, openat: 56, close: 57, pipe2: 59, getdents64: 61, llseek: 62, read: 63,
  write: 64, readv: 65, writev: 66, pread64: 67, pwrite64: 68, sendfile64: 71, splice: 76,
  readlinkat: 78, fsync: 82, fdatasync: 83, exit: 93, exit_group: 94, waitid: 95, set_tid_address: 96,
  setitimer: 103, sched_setscheduler: 119, sched_getaffinity: 123, sched_yield: 124, kill: 129,
  tkill: 130, sigaltstack: 132, rt_sigsuspend: 133, rt_sigaction: 134, rt_sigprocmask: 135,
  rt_sigpending: 136, setregid: 143, setgid: 144, setreuid: 145, setuid: 146, setresuid: 147,
  setresgid: 149, setpgid: 154, getpgid: 155, getsid: 156, setsid: 157, getgroups: 158,
  setgroups: 159, uname: 160, getrusage: 165, umask: 166, prctl: 167, getpid: 172, getppid: 173,
  getuid: 174, geteuid: 175, getgid: 176, getegid: 177, gettid: 178, sysinfo: 179, socket: 198,
  socketpair: 199, bind: 200, listen: 201, accept: 202, connect: 203, getsockname: 204,
  getpeername: 205, sendto: 206, recvfrom: 207, setsockopt: 208, getsockopt: 209, shutdown: 210,
  sendmsg: 211, recvmsg: 212, clone: 220, execve: 221, accept4: 242, wasm_get_args: 245, wait4: 260,
  prlimit64: 261, renameat2: 276, getrandom: 278, memfd_create: 279, statx: 291,
  clock_gettime64: 403, clock_getres_time64: 406, clock_nanosleep_time64: 407,
  utimensat_time64: 412, pselect6_time64: 413, ppoll_time64: 414, futex_time64: 422,
  faccessat2: 439,
  // xattrs
  setxattr: 5, lsetxattr: 6, fsetxattr: 7, getxattr: 8, lgetxattr: 9, fgetxattr: 10, listxattr: 11,
  llistxattr: 12, flistxattr: 13,
} as const;

const AT_FDCWD = -100;
const AT_SYMLINK_NOFOLLOW = 0x100;
const AT_REMOVEDIR = 0x200;
const AT_EMPTY_PATH = 0x1000;
const O_LARGEFILE = 0o100000;
const STATX_BASIC_STATS = 0x7ff;

const ENOMEM = 12, EINVAL = 22, ENOSYS = 38;

const CLONE_VM = 0x100, CLONE_FS = 0x200, CLONE_FILES = 0x400, CLONE_SIGHAND = 0x800;
const CLONE_THREAD = 0x10000, CLONE_SYSVSEM = 0x40000, CLONE_SETTLS = 0x80000;
const CLONE_PARENT_SETTID = 0x100000, CLONE_CHILD_CLEARTID = 0x200000, CLONE_CHILD_SETTID = 0x1000000;
const CLONE_PIDFD = 0x1000;

const MAP_SHARED = 0x01, MAP_FIXED = 0x10, MAP_ANONYMOUS = 0x20, MAP_FIXED_NOREPLACE = 0x100000;
const PROT_WRITE = 0x2;
const MREMAP_MAYMOVE = 1, MREMAP_FIXED = 2;
const MADV_DONTNEED = 4;
const SIGCHLD = 17, SIGPOLL = 29;

/** Marks a clone entry that is a __wasm_thread_spawn start function (fn(tid, arg)). */
const THREAD_ENTRY = 0x80000000;

// ---------------------------------------------------------------------------
// Which modules and imports this bridge serves.

const wali_modules = new WeakMap<WebAssembly.Module, boolean>();

export function is_wali_module(module: WebAssembly.Module): boolean {
  let v = wali_modules.get(module);
  if (v === undefined) {
    v = WebAssembly.Module.imports(module).some((i) => i.module === "wali");
    wali_modules.set(module, v);
  }
  return v;
}

export function wali_import_supported(module: string, name: string, kind: string): boolean {
  return module === "wali" && kind === "function" && Object.hasOwn(handlers_template, name);
}

// The import names this bridge provides (filled in below; used for the check above).
const handlers_template: Record<string, true> = {};

// ---------------------------------------------------------------------------

type Fn = (...args: any[]) => any;

export function wali_process(host: UserExtensionHost): UserExtension {
  const { memory, module } = host.context;
  const kernel = host.kernel.exports;
  const K = (nr: number, a = 0, b = 0, c = 0, d = 0, e = 0, f = 0): number =>
    host.syscall(nr, a | 0, b | 0, c | 0, d | 0, e | 0, f | 0);
  const R = (x: number): bigint => BigInt(x);

  const exports = () => host.instance()!.exports as Record<string, any>;
  let space: AddressSpace | null = null;
  const as = (): AddressSpace => {
    if (space) return space;
    const ex = exports();
    const hb = ex.__heap_base instanceof WebAssembly.Global ? (ex.__heap_base.value as number) >>> 0 : memory.buffer.byteLength;
    space = new AddressSpace(memory, hb);
    space.init();
    return space;
  };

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
  const p32 = (x: number) => x >>> 0;
  const ld32 = (a: number) => (mem(p32(a) + 4), dv.getInt32(p32(a), true));
  const ldu32 = (a: number) => (mem(p32(a) + 4), dv.getUint32(p32(a), true));
  const ld64 = (a: number) => (mem(p32(a) + 8), dv.getBigInt64(p32(a), true));
  const st32 = (a: number, v: number) => (mem(p32(a) + 4), dv.setInt32(p32(a), v, true));
  const st16 = (a: number, v: number) => (mem(p32(a) + 2), dv.setUint16(p32(a), v, true));
  const ld16 = (a: number) => (mem(p32(a) + 2), dv.getUint16(p32(a), true));
  const st64 = (a: number, v: bigint) => (mem(p32(a) + 8), dv.setBigInt64(p32(a), v, true));
  const st64n = (a: number, v: number) => st64(a, BigInt(Math.trunc(v)));
  const zero = (a: number, n: number) => (mem(p32(a) + n), u8.fill(0, p32(a), p32(a) + n));
  const copy = (to: number, from: number, n: number) => (mem(Math.max(p32(to), p32(from)) + n), u8.copyWithin(p32(to), p32(from), p32(from) + n));
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const cstr = (a: number): string => {
    mem();
    const s = p32(a);
    let e = s;
    while (e < u8.length && u8[e] !== 0) e++;
    return dec.decode(u8.slice(s, e));
  };
  const put = (a: number, bytes: Uint8Array) => (mem(p32(a) + bytes.length), u8.set(bytes, p32(a)));

  // 64-bit arguments as (low, high) register pairs.
  const lo = (x: bigint) => Number(BigInt.asUintN(32, x)) | 0;
  const hi = (x: bigint) => Number(BigInt.asIntN(32, x >> 32n));
  const i32 = (x: bigint) => Number(BigInt.asIntN(32, x));

  // --- per-thread scratch memory in the user's address space -----------------
  // Kernel calls need user addresses for the structs the bridge converts.
  // Allocation is a stack, so a signal handler's syscalls nest safely.
  const SCRATCH = 64 * 1024;
  let scratch = 0;
  let scratch_top = 0;
  const salloc = (n: number): number => {
    if (!scratch) {
      scratch = as().alloc(SCRATCH / PAGE, { dirty: false });
      if (!scratch) throw new Error("wali: no memory for scratch space");
      scratch_top = 0;
    }
    const off = scratch_top;
    scratch_top = align_up(scratch_top + n, 16);
    if (scratch_top > SCRATCH) throw new Error("wali: scratch space exhausted");
    return scratch + off;
  };
  const scoped = <T>(f: () => T): T => {
    const mark = scratch_top;
    try {
      return f();
    } finally {
      scratch_top = mark;
    }
  };
  const release_scratch = () => {
    if (scratch && scratch_top === 0) {
      as().free(scratch, SCRATCH / PAGE);
      scratch = 0;
    }
  };
  const sstr = (s: string): number => {
    const b = enc.encode(s);
    const a = salloc(b.length + 1);
    put(a, b);
    st8(a + b.length, 0);
    return a;
  };
  const st8 = (a: number, v: number) => (mem(p32(a) + 1), (u8[p32(a)] = v));

  // --- file-backed shared mappings, written back on msync/munmap/exit ---------
  interface SharedMap { addr: number; len: number; fd: number; off: bigint }
  const shared_maps: SharedMap[] = [];
  const writeback = (m: SharedMap, from: number, to: number) => {
    let done = from;
    while (done < to) {
      const n = K(NR.pwrite64, m.fd, m.addr + done, Math.min(to - done, 1 << 24), lo(m.off + BigInt(done)), hi(m.off + BigInt(done)));
      if (n <= 0) break;
      done += n;
    }
  };
  const sync_range = (addr: number, len: number, drop: boolean) => {
    const a = p32(addr), e = a + len;
    for (let i = shared_maps.length - 1; i >= 0; i--) {
      const m = shared_maps[i]!;
      const s = Math.max(a, m.addr), t = Math.min(e, m.addr + m.len);
      if (s >= t) continue;
      writeback(m, s - m.addr, t - m.addr);
      if (drop && s <= m.addr && t >= m.addr + m.len) {
        K(NR.close, m.fd);
        shared_maps.splice(i, 1);
      }
    }
  };
  const sync_all = () => {
    for (const m of shared_maps) writeback(m, 0, m.len);
  };

  // --- process start: arguments and environment ------------------------------
  let argv: Uint8Array[] = [];
  let envp: Uint8Array[] = [];
  let have_args = false;
  const load_args = () => {
    if (have_args) return;
    have_args = true;
    const f = (kernel as unknown as { get_args_length?: () => number }).get_args_length;
    let size = typeof f === "function" ? f() >>> 0 : 0;
    if (!size) size = 4 * 65536;
    const pages = Math.ceil(size / PAGE);
    const space = as();
    const at = space.alloc(pages, { dirty: false });
    if (!at) return;
    try {
      if (K(NR.wasm_get_args, at, size) < 0) return;
      // struct { int len, envc, argc; char **argv, **envp; char data[]; }
      const envc = ld32(at + 4), argc = ld32(at + 8);
      const av = ldu32(at + 12), ev = ldu32(at + 16);
      const bytes = (p: number) => {
        mem();
        const s = p32(p);
        let e = s;
        while (e < u8.length && u8[e] !== 0) e++;
        return u8.slice(s, e);
      };
      argv = Array.from({ length: argc }, (_, i) => bytes(ldu32(av + 4 * i)));
      envp = Array.from({ length: envc }, (_, i) => bytes(ldu32(ev + 4 * i)));
    } finally {
      space.free(at, pages);
    }
  };

  // The environment reaches wali-musl as a file of NAME=value lines. Ours is
  // a memfd, named through /proc/self/fd; it is closed once libc has read it.
  let env_fd = -1;
  let env_path = "";
  let env_reader = -1;
  // An unnamed file: a memfd, else an O_TMPFILE in a tmpfs.
  const env_file = (): number =>
    scoped(() => {
      let fd = K(NR.memfd_create, sstr("wali-env"), 1 /* MFD_CLOEXEC */);
      const O_TMPFILE_RDWR_CLOEXEC = 0o20200000 | 0o2 | 0o2000000;
      for (const dir of ["/dev/shm", "/tmp"]) {
        if (fd >= 0) break;
        fd = K(NR.openat, AT_FDCWD, sstr(dir), O_TMPFILE_RDWR_CLOEXEC, 0o600);
      }
      return fd;
    });
  const close_env = () => {
    if (env_fd >= 0) K(NR.close, env_fd);
    env_fd = -1;
    env_reader = -1;
  };

  // --- signals ----------------------------------------------------------------
  const siginfo_handler = (fn: number, sig: number): number =>
    scoped(() => {
      const kinfo = salloc(128), info = salloc(128), uc = salloc(1024);
      const r = kernel.copy_siginfo(kinfo);
      zero(info, 128);
      zero(uc, 1024);
      if (r === 0) {
        // 32-bit kernel siginfo: the union starts at 12. LP64 (WALI): at 16.
        st32(info, ld32(kinfo));
        st32(info + 4, ld32(kinfo + 4));
        st32(info + 8, ld32(kinfo + 8));
        const signo = ld32(kinfo);
        if (signo === SIGPOLL) {
          st64n(info + 16, ld32(kinfo + 12));
          st32(info + 24, ld32(kinfo + 16));
        } else {
          st32(info + 16, ld32(kinfo + 12));
          st32(info + 20, ld32(kinfo + 16));
          st32(info + 24, ld32(kinfo + 20));
          if (signo === SIGCHLD) {
            st64n(info + 32, ld32(kinfo + 24));
            st64n(info + 40, ld32(kinfo + 28));
          }
        }
      }
      const table = exports().__indirect_function_table as WebAssembly.Table;
      const f = table.get(fn >>> 0) as Fn;
      f(sig, info, uc);
      return r;
    });

  // --- struct conversions -----------------------------------------------------
  const makedev = (major: number, minor: number): bigint =>
    ((BigInt(major & 0xfffff000) << 32n) | (BigInt(major & 0xfff) << 8n) | (BigInt(minor & 0xffffff00) << 12n) | BigInt(minor & 0xff));
  // kernel statx -> WALI (x86-64) struct stat
  const statx_to_stat = (sx: number, st: number) => {
    zero(st, 144);
    st64(st + 0, makedev(ldu32(sx + 136), ldu32(sx + 140)));
    st64(st + 8, ld64(sx + 32));
    st64n(st + 16, ldu32(sx + 16));
    st32(st + 24, ld16(sx + 28));
    st32(st + 28, ld32(sx + 20));
    st32(st + 32, ld32(sx + 24));
    st64(st + 40, makedev(ldu32(sx + 128), ldu32(sx + 132)));
    st64(st + 48, ld64(sx + 40));
    st64n(st + 56, ldu32(sx + 4));
    st64(st + 64, ld64(sx + 48));
    const ts = (dst: number, src: number) => {
      st64(dst, ld64(src));
      st64n(dst + 8, ldu32(src + 8));
    };
    ts(st + 72, sx + 64); // atime
    ts(st + 88, sx + 112); // mtime
    ts(st + 104, sx + 96); // ctime
  };
  const do_stat = (dirfd: number, path: number, flags: number, st: number): number =>
    scoped(() => {
      const sx = salloc(256);
      const r = K(NR.statx, dirfd, path, flags, STATX_BASIC_STATS, sx);
      if (r < 0) return r;
      statx_to_stat(sx, st);
      return 0;
    });
  // WALI timeval {i64 sec, i64 usec} -> kernel timespec64 {i64 sec, i64 nsec}
  const tv_to_ts = (tv: number, ts: number) => {
    st64(ts, ld64(tv));
    st64(ts + 8, ld64(tv + 8) * 1000n);
  };
  // kernel rusage (32-bit longs, old timeval) -> WALI rusage
  const rusage_out = (k: number, w: number) => {
    zero(w, 144);
    st64n(w + 0, ld32(k + 0));
    st64n(w + 8, ld32(k + 4));
    st64n(w + 16, ld32(k + 8));
    st64n(w + 24, ld32(k + 12));
    for (let i = 0; i < 14; i++) st64n(w + 32 + 8 * i, ld32(k + 16 + 4 * i));
  };
  // kernel 32-bit siginfo -> WALI siginfo (for waitid)
  const siginfo_out = (k: number, w: number) => {
    zero(w, 128);
    for (const o of [0, 4, 8]) st32(w + o, ld32(k + o));
    st32(w + 16, ld32(k + 12));
    st32(w + 20, ld32(k + 16));
    st32(w + 24, ld32(k + 20));
    st64n(w + 32, ld32(k + 24));
    st64n(w + 40, ld32(k + 28));
  };
  // epoll_event: WALI is packed {u32, u64} (12 bytes), the 32-bit kernel's is 16 bytes.
  const epoll_wait = (epfd: number, events: number, max: number, timeout: number, sigmask: number, sigsetsize: number): number =>
    scoped(() => {
      if (max <= 0) return -EINVAL;
      const n = Math.min(max, 2048);
      const k = salloc(16 * n);
      const r = K(NR.epoll_pwait, epfd, k, n, timeout, sigmask, sigsetsize);
      for (let i = 0; i < r; i++) {
        st32(events + 12 * i, ld32(k + 16 * i));
        st64(events + 12 * i + 4, ld64(k + 16 * i + 8));
      }
      return r;
    });

  // msghdr: WALI {name, namelen, iov, iovlen, pad, control, controllen, pad, flags} (36 bytes),
  // kernel {name, namelen, iov, iovlen, control, controllen, flags} (28 bytes). Control
  // messages: WALI cmsghdr is {u32 len, pad, level, type} (16), kernel {len, level, type} (12).
  const msg_in = (w: number, k: number, kctl: number) => {
    st32(k + 0, ld32(w + 0));
    st32(k + 4, ld32(w + 4));
    st32(k + 8, ld32(w + 8));
    st32(k + 12, ld32(w + 12));
    const wctl = ld32(w + 20), wlen = ldu32(w + 24);
    let ko = 0;
    if (wctl && wlen) {
      let wo = 0;
      while (wo + 16 <= wlen) {
        const len = ldu32(wctl + wo);
        if (len < 16 || wo + len > wlen) break;
        const data = len - 16;
        st32(kctl + ko, 12 + data);
        st32(kctl + ko + 4, ld32(wctl + wo + 8));
        st32(kctl + ko + 8, ld32(wctl + wo + 12));
        copy(kctl + ko + 12, wctl + wo + 16, data);
        ko += align_up(12 + data, 4);
        wo += align_up(len, 8);
      }
    }
    st32(k + 16, wctl && wlen ? kctl : 0);
    st32(k + 20, wctl && wlen ? ko : 0);
    st32(k + 24, ld32(w + 32));
  };
  const msg_out = (k: number, w: number) => {
    st32(w + 4, ld32(k + 4));
    st32(w + 32, ld32(k + 24));
    const wctl = ld32(w + 20), wlen = ldu32(w + 24);
    const kctl = ld32(k + 16), klen = ldu32(k + 20);
    let wo = 0;
    if (wctl && kctl) {
      let ko = 0;
      while (ko + 12 <= klen) {
        const len = ldu32(kctl + ko);
        if (len < 12 || ko + len > klen) break;
        const data = len - 12;
        if (wo + 16 + data > wlen) {
          st32(w + 32, ld32(w + 32) | 0x8); // MSG_CTRUNC
          break;
        }
        st32(wctl + wo, 16 + data);
        st32(wctl + wo + 4, 0);
        st32(wctl + wo + 8, ld32(kctl + ko + 4));
        st32(wctl + wo + 12, ld32(kctl + ko + 8));
        copy(wctl + wo + 16, kctl + ko + 12, data);
        wo += align_up(16 + data, 8);
        ko += align_up(len, 4);
      }
    }
    st32(w + 24, Math.min(wo, wlen));
  };

  // --- mmap -------------------------------------------------------------------
  const mmap = (addr: number, len: number, prot: number, flags: number, fd: number, off: bigint): bigint => {
    const length = p32(len);
    if (length === 0) return R(-EINVAL);
    const pages = Math.ceil(length / PAGE);
    const space = as();
    let at: number;
    let dirty = true;
    if (flags & (MAP_FIXED | MAP_FIXED_NOREPLACE)) {
      at = p32(addr);
      if (at % PAGE) return R(-EINVAL);
      if (!space.claim(at, pages, !(flags & MAP_FIXED_NOREPLACE))) return R(flags & MAP_FIXED_NOREPLACE ? -17 : -ENOMEM);
    } else {
      const out = { dirty: false };
      at = space.alloc(pages, out);
      if (!at) return R(-ENOMEM);
      dirty = out.dirty;
    }
    if (flags & MAP_ANONYMOUS) {
      if (dirty) zero(at, pages * PAGE);
      return BigInt(at);
    }
    // A file mapping is a copy of the file, read now.
    let done = 0;
    while (done < length) {
      const o = off + BigInt(done);
      const n = K(NR.pread64, fd, at + done, Math.min(length - done, 1 << 24), lo(o), hi(o));
      if (n < 0) {
        space.free(at, pages);
        return R(n);
      }
      if (n === 0) break;
      done += n;
    }
    if (dirty || done < length) zero(at + done, pages * PAGE - done);
    if ((flags & MAP_SHARED) && (prot & PROT_WRITE)) {
      const dup = K(NR.fcntl64, fd, 1030 /* F_DUPFD_CLOEXEC */, 0);
      if (dup >= 0) shared_maps.push({ addr: at, len: length, fd: dup, off });
    }
    return BigInt(at);
  };
  const munmap = (addr: number, len: number): bigint => {
    const a = p32(addr), length = p32(len);
    if (a % PAGE || length === 0) return R(-EINVAL);
    sync_range(a, length, true);
    as().free(a, Math.ceil(length / PAGE));
    return 0n;
  };
  const mremap = (old: number, old_len: number, new_len: number, flags: number, new_addr: number): bigint => {
    const a = p32(old);
    const op = Math.ceil(p32(old_len) / PAGE), np = Math.ceil(p32(new_len) / PAGE);
    if (a % PAGE || np === 0) return R(-EINVAL);
    if (flags & MREMAP_FIXED) return R(-EINVAL);
    const space = as();
    if (np <= op) {
      if (np < op) space.free(a + np * PAGE, op - np);
      return BigInt(a);
    }
    if (op && space.extend(a, op, np)) {
      zero(a + op * PAGE, (np - op) * PAGE);
      return BigInt(a);
    }
    if (!(flags & MREMAP_MAYMOVE)) return R(-ENOMEM);
    const out = { dirty: false };
    const to = space.alloc(np, out);
    if (!to) return R(-ENOMEM);
    copy(to, a, p32(old_len));
    if (out.dirty) zero(to + p32(old_len), np * PAGE - p32(old_len));
    for (const m of shared_maps) if (m.addr === a) m.addr = to;
    space.free(a, op);
    return BigInt(to);
  };

  // --- clone ------------------------------------------------------------------
  const sets_sp = WebAssembly.Module.exports(module).some((e) => e.name === "__lot_clone_sets_sp");

  // ---------------------------------------------------------------------------
  // The imports. Arguments arrive as the wasm signature gives them: i32 as
  // (signed) numbers, i64 as bigints. Every syscall returns i64.

  const sys: Record<string, Fn> = {
    // files
    SYS_read: (fd, b, n) => R(K(NR.read, fd, b, n)),
    SYS_write: (fd, b, n) => R(K(NR.write, fd, b, n)),
    SYS_readv: (fd, v, n) => R(K(NR.readv, fd, v, n)),
    SYS_writev: (fd, v, n) => R(K(NR.writev, fd, v, n)),
    SYS_pread64: (fd, b, n, o: bigint) => R(K(NR.pread64, fd, b, n, lo(o), hi(o))),
    SYS_pwrite64: (fd, b, n, o: bigint) => R(K(NR.pwrite64, fd, b, n, lo(o), hi(o))),
    SYS_open: (path, flags, mode) => sys.SYS_openat!(AT_FDCWD, path, flags, mode),
    SYS_openat: (dirfd, path, flags, mode) => {
      const r = K(NR.openat, dirfd, path, flags | O_LARGEFILE, mode);
      if (env_fd >= 0 && r >= 0 && cstr(path) === env_path) env_reader = r;
      return R(r);
    },
    SYS_close: (fd) => {
      const r = K(NR.close, fd);
      if (env_fd >= 0 && fd === env_reader) close_env();
      return R(r);
    },
    SYS_lseek: (fd, off: bigint, whence) =>
      scoped(() => {
        const res = salloc(8);
        const r = K(NR.llseek, fd, hi(off), lo(off), res, whence);
        return r < 0 ? R(r) : ld64(res);
      }),
    SYS_dup: (fd) => R(K(NR.dup, fd)),
    SYS_dup2: (a, b) => {
      if (a === b) {
        const r = K(NR.fcntl64, a, 1 /* F_GETFD */, 0);
        return R(r < 0 ? r : b);
      }
      return R(K(NR.dup3, a, b, 0));
    },
    SYS_dup3: (a, b, f) => R(K(NR.dup3, a, b, f)),
    SYS_fcntl: (fd, cmd, arg: bigint) => {
      // F_GETLK/F_SETLK/F_SETLKW take a struct flock, which for the 32-bit
      // kernel is the *64 commands' struct flock64: the same layout as x86-64's.
      const c = cmd === 5 ? 12 : cmd === 6 ? 13 : cmd === 7 ? 14 : cmd;
      return R(K(NR.fcntl64, fd, c, i32(arg)));
    },
    SYS_pipe: (p) => R(K(NR.pipe2, p, 0)),
    SYS_pipe2: (p, f) => R(K(NR.pipe2, p, f)),
    SYS_ioctl: (fd, req, arg) => R(K(NR.ioctl, fd, req, arg)),
    SYS_flock: (fd, op) => R(K(NR.flock, fd, op)),
    SYS_fsync: (fd) => R(K(NR.fsync, fd)),
    SYS_fdatasync: (fd) => R(K(NR.fdatasync, fd)),
    SYS_ftruncate: (fd, len: bigint) => R(K(NR.ftruncate64, fd, lo(len), hi(len))),
    SYS_fadvise: () => 0n,
    SYS_getdents64: (fd, d, n) => R(K(NR.getdents64, fd, d, n)),
    SYS_sendfile: (out, inp, off, n) => R(K(NR.sendfile64, out, inp, off, n)),
    SYS_splice: (a, ao, b, bo, n, f) => R(K(NR.splice, a, ao, b, bo, n, f)),

    // metadata
    SYS_stat: (path, st) => R(do_stat(AT_FDCWD, path, 0, st)),
    SYS_lstat: (path, st) => R(do_stat(AT_FDCWD, path, AT_SYMLINK_NOFOLLOW, st)),
    SYS_fstat: (fd, st) => R(scoped(() => do_stat(fd, sstr(""), AT_EMPTY_PATH, st))),
    SYS_newfstatat: (dirfd, path, st, flags) => R(do_stat(dirfd, path, flags, st)),
    SYS_statx: (dirfd, path, flags, mask, buf) => R(K(NR.statx, dirfd, path, flags, mask, buf)),
    SYS_statfs: (path, buf) => R(statfs(NR.statfs64, path, buf)),
    SYS_fstatfs: (fd, buf) => R(statfs(NR.fstatfs64, fd, buf)),
    SYS_access: (path, mode) => R(K(NR.faccessat, AT_FDCWD, path, mode)),
    SYS_faccessat: (dirfd, path, mode, flags) =>
      R(flags ? K(NR.faccessat2, dirfd, path, mode, flags) : K(NR.faccessat, dirfd, path, mode)),
    SYS_faccessat2: (dirfd, path, mode, flags) => R(K(NR.faccessat2, dirfd, path, mode, flags)),
    SYS_readlink: (path, b, n) => R(K(NR.readlinkat, AT_FDCWD, path, b, n)),
    SYS_readlinkat: (dirfd, path, b, n) => R(K(NR.readlinkat, dirfd, path, b, n)),
    SYS_chmod: (path, mode) => R(K(NR.fchmodat, AT_FDCWD, path, mode)),
    SYS_fchmod: (fd, mode) => R(K(NR.fchmod, fd, mode)),
    SYS_fchmodat: (dirfd, path, mode) => R(K(NR.fchmodat, dirfd, path, mode)),
    SYS_chown: (path, u, g) => R(K(NR.fchownat, AT_FDCWD, path, u, g, 0)),
    SYS_lchown: (path, u, g) => R(K(NR.fchownat, AT_FDCWD, path, u, g, AT_SYMLINK_NOFOLLOW)),
    SYS_fchown: (fd, u, g) => R(K(NR.fchown, fd, u, g)),
    SYS_fchownat: (dirfd, path, u, g, f) => R(K(NR.fchownat, dirfd, path, u, g, f)),
    SYS_utimensat: (dirfd, path, ts, f) => R(K(NR.utimensat_time64, dirfd, path, ts, f)),
    SYS_utimes: (path, tv) => R(utimes(AT_FDCWD, path, tv)),
    SYS_futimesat: (dirfd, path, tv) => R(utimes(dirfd, path, tv)),
    SYS_umask: (m) => R(K(NR.umask, m)),
    SYS_fgetxattr: (fd, n, v, s) => R(K(NR.fgetxattr, fd, n, v, s)),
    SYS_fsetxattr: (fd, n, v, s, f) => R(K(NR.fsetxattr, fd, n, v, s, f)),
    SYS_flistxattr: (fd, l, s) => R(K(NR.flistxattr, fd, l, s)),
    SYS_lgetxattr: (p, n, v, s) => R(K(NR.lgetxattr, p, n, v, s)),
    SYS_lsetxattr: (p, n, v, s, f) => R(K(NR.lsetxattr, p, n, v, s, f)),
    SYS_listxattr: (p, l, s) => R(K(NR.listxattr, p, l, s)),
    SYS_llistxattr: (p, l, s) => R(K(NR.llistxattr, p, l, s)),

    // directories and names
    SYS_getcwd: (b, n) => R(K(NR.getcwd, b, n)),
    SYS_chdir: (p) => R(K(NR.chdir, p)),
    SYS_fchdir: (fd) => R(K(NR.fchdir, fd)),
    SYS_chroot: (p) => R(K(NR.chroot, p)),
    SYS_mount: (src, dst, type, flags: bigint, data) => R(K(NR.mount, src, dst, type, lo(flags), data)),
    SYS_umount2: (p, f) => R(K(NR.umount2, p, f)),
    SYS_pivot_root: (n, o) => R(K(NR.pivot_root, n, o)),
    SYS_mkdir: (p, m) => R(K(NR.mkdirat, AT_FDCWD, p, m)),
    SYS_mkdirat: (d, p, m) => R(K(NR.mkdirat, d, p, m)),
    SYS_mknodat: (d, p, m, dev: bigint) => {
      // userspace dev_t -> the kernel's 32-bit encoding
      const major = Number(((dev >> 32n) & 0xfffff000n) | ((dev >> 8n) & 0xfffn));
      const minor = Number(((dev >> 12n) & 0xffffff00n) | (dev & 0xffn));
      return R(K(NR.mknodat, d, p, m, (minor & 0xff) | (major << 8) | ((minor & ~0xff) << 12)));
    },
    SYS_rmdir: (p) => R(K(NR.unlinkat, AT_FDCWD, p, AT_REMOVEDIR)),
    SYS_unlink: (p) => R(K(NR.unlinkat, AT_FDCWD, p, 0)),
    SYS_unlinkat: (d, p, f) => R(K(NR.unlinkat, d, p, f)),
    SYS_rename: (a, b) => R(K(NR.renameat2, AT_FDCWD, a, AT_FDCWD, b, 0)),
    SYS_renameat: (da, a, db, b) => R(K(NR.renameat2, da, a, db, b, 0)),
    SYS_renameat2: (da, a, db, b, f) => R(K(NR.renameat2, da, a, db, b, f)),
    SYS_link: (a, b) => R(K(NR.linkat, AT_FDCWD, a, AT_FDCWD, b, 0)),
    SYS_linkat: (da, a, db, b, f) => R(K(NR.linkat, da, a, db, b, f)),
    SYS_symlink: (a, b) => R(K(NR.symlinkat, a, AT_FDCWD, b)),
    SYS_symlinkat: (a, d, b) => R(K(NR.symlinkat, a, d, b)),

    // polling and events
    SYS_poll: (fds, nfds: bigint, timeout) =>
      scoped(() => {
        let ts = 0;
        if (timeout >= 0) {
          ts = salloc(16);
          st64n(ts, Math.floor(timeout / 1000));
          st64n(ts + 8, (timeout % 1000) * 1e6);
        }
        return R(K(NR.ppoll_time64, fds, i32(nfds), ts, 0, 8));
      }),
    SYS_ppoll: (fds, nfds: bigint, ts, mask, size) => R(K(NR.ppoll_time64, fds, i32(nfds), ts, mask, size)),
    SYS_select: (n, r, w, e, tv) =>
      scoped(() => {
        let ts = 0;
        if (tv) {
          ts = salloc(16);
          tv_to_ts(tv, ts);
        }
        const res = K(NR.pselect6_time64, n, r, w, e, ts, 0);
        if (tv && res >= 0) {
          st64(tv, ld64(ts));
          st64(tv + 8, ld64(ts + 8) / 1000n);
        }
        return R(res);
      }),
    SYS_pselect6: (n, r, w, e, ts, sig) => R(K(NR.pselect6_time64, n, r, w, e, ts, sig)),
    SYS_epoll_create: (size) => R(size <= 0 ? -EINVAL : K(NR.epoll_create1, 0)),
    SYS_epoll_create1: (f) => R(K(NR.epoll_create1, f)),
    SYS_epoll_ctl: (epfd, op, fd, ev) =>
      scoped(() => {
        let k = 0;
        if (ev) {
          k = salloc(16);
          st32(k, ld32(ev));
          st32(k + 4, 0);
          st64(k + 8, ld64(ev + 4));
        }
        return R(K(NR.epoll_ctl, epfd, op, fd, k));
      }),
    SYS_epoll_wait: (epfd, ev, max, timeout) => R(epoll_wait(epfd, ev, max, timeout, 0, 8)),
    SYS_epoll_pwait: (epfd, ev, max, timeout, mask, size) => R(epoll_wait(epfd, ev, max, timeout, mask, size)),
    SYS_eventfd: (n) => R(K(NR.eventfd2, n, 0)),
    SYS_eventfd2: (n, f) => R(K(NR.eventfd2, n, f)),
    SYS_inotify_init: () => R(K(NR.inotify_init1, 0)),
    SYS_inotify_init1: (f) => R(K(NR.inotify_init1, f)),
    SYS_inotify_add_watch: (fd, p, m) => R(K(NR.inotify_add_watch, fd, p, m)),
    SYS_inotify_rm_watch: (fd, w) => R(K(NR.inotify_rm_watch, fd, w)),

    // sockets
    SYS_socket: (d, t, p) => R(K(NR.socket, d, t, p)),
    SYS_socketpair: (d, t, p, sv) => R(K(NR.socketpair, d, t, p, sv)),
    SYS_bind: (fd, a, l) => R(K(NR.bind, fd, a, l)),
    SYS_listen: (fd, n) => R(K(NR.listen, fd, n)),
    SYS_accept: (fd, a, l) => R(K(NR.accept, fd, a, l)),
    SYS_accept4: (fd, a, l, f) => R(K(NR.accept4, fd, a, l, f)),
    SYS_connect: (fd, a, l) => R(K(NR.connect, fd, a, l)),
    SYS_getsockname: (fd, a, l) => R(K(NR.getsockname, fd, a, l)),
    SYS_getpeername: (fd, a, l) => R(K(NR.getpeername, fd, a, l)),
    SYS_sendto: (fd, b, n, f, a, l) => R(K(NR.sendto, fd, b, n, f, a, l)),
    SYS_recvfrom: (fd, b, n, f, a, l) => R(K(NR.recvfrom, fd, b, n, f, a, l)),
    SYS_shutdown: (fd, h) => R(K(NR.shutdown, fd, h)),
    // SO_RCVTIMEO/SO_SNDTIMEO take a 64-bit timeval: the kernel's *_NEW options.
    SYS_setsockopt: (fd, lvl, name, v, l) => R(K(NR.setsockopt, fd, lvl, sockopt(lvl, name), v, l)),
    SYS_getsockopt: (fd, lvl, name, v, l) => R(K(NR.getsockopt, fd, lvl, sockopt(lvl, name), v, l)),
    SYS_sendmsg: (fd, msg, flags) =>
      scoped(() => {
        const k = salloc(28);
        const ctl = salloc(Math.max(16, ldu32(msg + 24)));
        msg_in(msg, k, ctl);
        return R(K(NR.sendmsg, fd, k, flags));
      }),
    SYS_recvmsg: (fd, msg, flags) =>
      scoped(() => {
        const k = salloc(28);
        const wlen = ldu32(msg + 24);
        const ctl = salloc(Math.max(16, wlen));
        msg_in(msg, k, ctl);
        st32(k + 16, ld32(msg + 20) ? ctl : 0);
        st32(k + 20, ld32(msg + 20) ? wlen : 0);
        const r = K(NR.recvmsg, fd, k, flags);
        if (r >= 0) msg_out(k, msg);
        return R(r);
      }),

    // processes
    SYS_getpid: () => R(K(NR.getpid)),
    SYS_getppid: () => R(K(NR.getppid)),
    SYS_gettid: () => R(K(NR.gettid)),
    SYS_getuid: () => R(K(NR.getuid)),
    SYS_geteuid: () => R(K(NR.geteuid)),
    SYS_getgid: () => R(K(NR.getgid)),
    SYS_getegid: () => R(K(NR.getegid)),
    SYS_getgroups: (n, l) => R(K(NR.getgroups, n, l)),
    SYS_setgroups: (n, l) => R(K(NR.setgroups, n, l)),
    SYS_setuid: (u) => R(K(NR.setuid, u)),
    SYS_setgid: (g) => R(K(NR.setgid, g)),
    SYS_setreuid: (a, b) => R(K(NR.setreuid, a, b)),
    SYS_setregid: (a, b) => R(K(NR.setregid, a, b)),
    SYS_setresuid: (a, b, c) => R(K(NR.setresuid, a, b, c)),
    SYS_setresgid: (a, b, c) => R(K(NR.setresgid, a, b, c)),
    SYS_getpgid: (p) => R(K(NR.getpgid, p)),
    SYS_setpgid: (p, g) => R(K(NR.setpgid, p, g)),
    SYS_getsid: (p) => R(K(NR.getsid, p)),
    SYS_setsid: () => R(K(NR.setsid)),
    SYS_kill: (p, s) => R(K(NR.kill, p, s)),
    SYS_tkill: (t, s) => R(K(NR.tkill, t, s)),
    SYS_wait4: (pid, status, options, ru) =>
      scoped(() => {
        const k = ru ? salloc(72) : 0;
        const r = K(NR.wait4, pid, status, options, k);
        if (ru && r >= 0) rusage_out(k, ru);
        return R(r);
      }),
    SYS_waitid: (type, id, info, options, ru) =>
      scoped(() => {
        const ki = info ? salloc(128) : 0;
        const kr = ru ? salloc(72) : 0;
        if (ki) zero(ki, 128);
        const r = K(NR.waitid, type, id, ki, options, kr);
        if (r >= 0) {
          if (info) siginfo_out(ki, info);
          if (ru) rusage_out(kr, ru);
        }
        return R(r);
      }),
    SYS_execve: (path, av, ev) => {
      sync_all();
      close_env();
      release_scratch();
      return R(K(NR.execve, path, av, ev));
    },
    SYS_exit: (code) => {
      release_scratch();
      return R(K(NR.exit, code));
    },
    SYS_exit_group: (code) => {
      sync_all();
      release_scratch();
      return R(K(NR.exit_group, code));
    },
    SYS_fork: () => R(-ENOSYS),
    SYS_getrusage: (who, ru) =>
      scoped(() => {
        const k = salloc(72);
        const r = K(NR.getrusage, who, k);
        if (r >= 0) rusage_out(k, ru);
        return R(r);
      }),
    SYS_getrlimit: (res, rl) => R(K(NR.prlimit64, 0, res, 0, rl)),
    SYS_setrlimit: (res, rl) => R(K(NR.prlimit64, 0, res, rl, 0)),
    SYS_prlimit64: (pid, res, n, o) => R(K(NR.prlimit64, pid, res, n, o)),
    SYS_prctl: (op, a: bigint, b: bigint, c: bigint, d: bigint) => R(K(NR.prctl, op, i32(a), i32(b), i32(c), i32(d))),
    SYS_uname: (u) => R(K(NR.uname, u)),
    SYS_sysinfo: (info) =>
      scoped(() => {
        const k = salloc(64);
        const r = K(NR.sysinfo, k);
        if (r < 0) return R(r);
        zero(info, 112);
        for (let i = 0; i < 10; i++) st64n(info + 8 * i, ldu32(k + 4 * i)); // uptime, loads[3], ram/swap
        st16(info + 80, ld16(k + 40));
        st64n(info + 88, ldu32(k + 44));
        st64n(info + 96, ldu32(k + 48));
        st32(info + 104, ld32(k + 52));
        return 0n;
      }),
    SYS_sched_yield: () => R(K(NR.sched_yield)),
    SYS_sched_getaffinity: (pid, n, m) => R(K(NR.sched_getaffinity, pid, n, m)),
    SYS_sched_setscheduler: (pid, pol, p) => R(K(NR.sched_setscheduler, pid, pol, p)),
    SYS_getrandom: (b, n, f) => R(K(NR.getrandom, b, n, f)),

    // time
    SYS_clock_gettime: (c, ts) => R(K(NR.clock_gettime64, c, ts)),
    SYS_clock_getres: (c, ts) => R(K(NR.clock_getres_time64, c, ts)),
    SYS_clock_nanosleep: (c, f, req, rem) => R(K(NR.clock_nanosleep_time64, c, f, req, rem)),
    SYS_nanosleep: (req, rem) => R(K(NR.clock_nanosleep_time64, 1 /* CLOCK_MONOTONIC */, 0, req, rem)),
    SYS_gettimeofday: (tv, tz) =>
      scoped(() => {
        if (tv) {
          const ts = salloc(16);
          const r = K(NR.clock_gettime64, 0, ts);
          if (r < 0) return R(r);
          st64(tv, ld64(ts));
          st64(tv + 8, ld64(ts + 8) / 1000n);
        }
        if (tz) zero(tz, 8);
        return 0n;
      }),
    SYS_setitimer: (which, nv, ov) =>
      scoped(() => {
        const kn = nv ? salloc(16) : 0, ko = ov ? salloc(16) : 0;
        if (nv) for (let i = 0; i < 4; i++) st32(kn + 4 * i, i32(ld64(nv + 8 * i)));
        const r = K(NR.setitimer, which, kn, ko);
        if (ov && r >= 0) for (let i = 0; i < 4; i++) st64n(ov + 8 * i, ld32(ko + 4 * i));
        return R(r);
      }),

    // signals
    SYS_rt_sigaction: (sig, act, old, size) =>
      scoped(() => {
        // WALI k_sigaction (packed): handler u32, flags u64, restorer u32, mask u32[2].
        // Kernel: handler, flags, restorer, mask (20 bytes).
        let ka = 0;
        const ko = old ? salloc(20) : 0;
        if (act) {
          ka = salloc(20);
          st32(ka, ld32(act));
          st32(ka + 4, ld32(act + 4));
          st32(ka + 8, ld32(act + 12));
          st32(ka + 12, ld32(act + 16));
          st32(ka + 16, ld32(act + 20));
        }
        const r = K(NR.rt_sigaction, sig, ka, ko, size);
        if (old && r >= 0) {
          st32(old, ld32(ko));
          st64n(old + 4, ldu32(ko + 4));
          st32(old + 12, ld32(ko + 8));
          st32(old + 16, ld32(ko + 12));
          st32(old + 20, ld32(ko + 16));
        }
        return R(r);
      }),
    SYS_rt_sigprocmask: (how, set, old, size) => R(K(NR.rt_sigprocmask, how, set, old, size)),
    SYS_rt_sigpending: (set, size) => R(K(NR.rt_sigpending, set, size)),
    SYS_rt_sigsuspend: (set, size) => R(K(NR.rt_sigsuspend, set, size)),
    SYS_rt_sigreturn: () => 0n,
    SYS_sigaltstack: (ss, old) => R(K(NR.sigaltstack, ss, old)),
    SYS_pause: () => R(K(NR.ppoll_time64, 0, 0, 0, 0, 8)),

    // threads and synchronisation
    SYS_futex: (addr, op, val, ts, addr2, val3) => R(K(NR.futex_time64, addr, op, val, ts, addr2, val3)),
    SYS_set_tid_address: (p) => R(K(NR.set_tid_address, p)),
    // The robust list head holds a long (64-bit here, 32-bit to the kernel): not passed on.
    SYS_set_robust_list: () => 0n,

    // memory
    SYS_mmap: (a, l, p, f, fd, o: bigint) => mmap(a, l, p, f, fd, o),
    SYS_munmap: (a, l) => munmap(a, l),
    SYS_mremap: (a, ol, nl, f, na) => mremap(a, ol, nl, f, na),
    SYS_mprotect: () => 0n,
    SYS_msync: (a, l) => (sync_range(a, p32(l), false), 0n),
    SYS_madvise: (a, l, advice) => {
      if (advice === MADV_DONTNEED && !shared_maps.some((m) => p32(a) < m.addr + m.len && m.addr < p32(a) + p32(l))) zero(a, p32(l));
      return 0n;
    },
    // The break never moves: libc falls back to mmap.
    SYS_brk: () => BigInt(as().base),
    SYS_shmget: () => R(-ENOSYS),
    SYS_shmat: () => R(-ENOSYS),
    SYS_shmdt: () => R(-ENOSYS),
  };

  const statfs = (nr: number, target: number, out: number): number =>
    scoped(() => {
      const k = salloc(88);
      let r = K(nr, target, 88, k);
      if (r === -EINVAL) r = K(nr, target, 84, k);
      if (r < 0) return r;
      // kernel statfs64 (32-bit words) -> WALI statfs (64-bit longs)
      zero(out, 120);
      st64n(out + 0, ldu32(k + 0));
      st64n(out + 8, ldu32(k + 4));
      for (let i = 0; i < 5; i++) st64(out + 16 + 8 * i, ld64(k + 8 + 8 * i));
      st32(out + 56, ld32(k + 48));
      st32(out + 60, ld32(k + 52));
      st64n(out + 64, ldu32(k + 56));
      st64n(out + 72, ldu32(k + 60));
      st64n(out + 80, ldu32(k + 64));
      return 0;
    });
  const utimes = (dirfd: number, path: number, tv: number): number =>
    scoped(() => {
      let ts = 0;
      if (tv) {
        ts = salloc(32);
        tv_to_ts(tv, ts);
        tv_to_ts(tv + 16, ts + 16);
      }
      return K(NR.utimensat_time64, dirfd, path, ts, 0);
    });
  const sockopt = (level: number, name: number): number =>
    level === 1 /* SOL_SOCKET */ && (name === 20 || name === 21) ? name + 46 /* SO_RCVTIMEO_NEW 66, SO_SNDTIMEO_NEW 67 */ : name;

  const aux: Record<string, Fn> = {
    __init: () => {
      as();
      load_args();
      return 0;
    },
    __deinit: () => 0,
    __proc_exit: (code) => {
      sync_all();
      release_scratch();
      K(NR.exit_group, code);
    },
    __cl_get_argc: () => {
      close_env();
      load_args();
      return argv.length;
    },
    __cl_get_argv_len: (i) => (load_args(), argv[i >>> 0]?.length ?? 0),
    __cl_copy_argv: (b, i) => {
      load_args();
      const a = argv[i >>> 0];
      if (!a) return -1;
      put(b, a);
      st8(p32(b) + a.length, 0);
      return 0;
    },
    __get_init_envfile: (b, size) => {
      load_args();
      if (envp.length === 0) return 0;
      const nl = new Uint8Array([10]);
      const parts: Uint8Array[] = [];
      envp.forEach((e, i) => {
        if (i) parts.push(nl);
        parts.push(e);
      });
      const fd = env_file();
      if (fd < 0) return 0;
      for (const part of parts) {
        let off = 0;
        while (off < part.length) {
          const n = scoped(() => {
            const len = Math.min(part.length - off, 32768);
            const at = salloc(len);
            put(at, part.subarray(off, off + len));
            return K(NR.write, fd, at, len);
          });
          if (n <= 0) {
            K(NR.close, fd);
            return 0;
          }
          off += n;
        }
      }
      const path = enc.encode(`/proc/self/fd/${fd}`);
      if (path.length + 1 > p32(size)) {
        K(NR.close, fd);
        return 0;
      }
      put(b, path);
      st8(p32(b) + path.length, 0);
      env_fd = fd;
      env_path = dec.decode(path);
      return 1;
    },
    __clone: (fn, _stack, flags, arg, va) => {
      let ptid = 0, tls = 0, ctid = 0;
      if (flags & (CLONE_PARENT_SETTID | CLONE_PIDFD | CLONE_SETTLS | CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID)) {
        ptid = ld32(va);
        tls = ld32(va + 4);
        ctid = ld32(va + 8);
      }
      void tls;
      // The child is a fresh instance: its stack pointer and TLS are the
      // module's initial ones unless its clone entry sets them. Only then may
      // it share this memory; otherwise it gets a copy.
      let f = flags & ~CLONE_SETTLS;
      if ((f & CLONE_VM) && !sets_sp && !(f & CLONE_THREAD)) f &= ~CLONE_VM;
      return K(NR.clone, fn, arg, f, ptid, ctid, 0);
    },
    __wasm_thread_spawn: (fn, arg) => {
      const flags = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM;
      return K(NR.clone, (fn | THREAD_ENTRY) | 0, arg, flags, 0, 0, 0);
    },
    // No unwinding across the host: setjmp returns once; longjmp ends the process.
    setjmp: () => 0,
    longjmp: () => {
      console.error("wali: longjmp is not supported; exiting");
      aux.__proc_exit!(134);
    },
  };

  const wali: Record<string, WebAssembly.ImportValue> = {};
  for (const [k, v] of Object.entries(sys)) wali[k] = v as WebAssembly.ImportValue;
  for (const [k, v] of Object.entries(aux)) wali[k] = v as WebAssembly.ImportValue;

  return {
    imports: { wali },
    entry(fn, arg) {
      if (!(fn & THREAD_ENTRY)) return undefined;
      return () => {
        const table = exports().__indirect_function_table as WebAssembly.Table;
        const f = table.get((fn & ~THREAD_ENTRY) >>> 0) as Fn;
        f(K(NR.gettid), arg);
        K(NR.exit, 0);
      };
    },
    siginfo_handler,
  };
}

// Names this bridge implements (for the import check before instantiation).
for (const name of [
  "SYS_read", "SYS_write", "SYS_readv", "SYS_writev", "SYS_pread64", "SYS_pwrite64", "SYS_open", "SYS_openat",
  "SYS_close", "SYS_lseek", "SYS_dup", "SYS_dup2", "SYS_dup3", "SYS_fcntl", "SYS_pipe", "SYS_pipe2", "SYS_ioctl",
  "SYS_flock", "SYS_fsync", "SYS_fdatasync", "SYS_ftruncate", "SYS_fadvise", "SYS_getdents64", "SYS_sendfile",
  "SYS_splice", "SYS_stat", "SYS_lstat", "SYS_fstat", "SYS_newfstatat", "SYS_statx", "SYS_statfs", "SYS_fstatfs",
  "SYS_access", "SYS_faccessat", "SYS_faccessat2", "SYS_readlink", "SYS_readlinkat", "SYS_chmod", "SYS_fchmod",
  "SYS_fchmodat", "SYS_chown", "SYS_lchown", "SYS_fchown", "SYS_fchownat", "SYS_utimensat", "SYS_utimes",
  "SYS_futimesat", "SYS_umask", "SYS_fgetxattr", "SYS_fsetxattr", "SYS_flistxattr", "SYS_lgetxattr",
  "SYS_lsetxattr", "SYS_listxattr", "SYS_llistxattr", "SYS_getcwd", "SYS_chdir", "SYS_fchdir", "SYS_chroot", "SYS_mount", "SYS_umount2", "SYS_pivot_root",
  "SYS_mkdir", "SYS_mkdirat", "SYS_mknodat", "SYS_rmdir", "SYS_unlink", "SYS_unlinkat", "SYS_rename",
  "SYS_renameat", "SYS_renameat2", "SYS_link", "SYS_linkat", "SYS_symlink", "SYS_symlinkat", "SYS_poll",
  "SYS_ppoll", "SYS_select", "SYS_pselect6", "SYS_epoll_create", "SYS_epoll_create1", "SYS_epoll_ctl",
  "SYS_epoll_wait", "SYS_epoll_pwait", "SYS_eventfd", "SYS_eventfd2", "SYS_inotify_init", "SYS_inotify_init1",
  "SYS_inotify_add_watch", "SYS_inotify_rm_watch", "SYS_socket", "SYS_socketpair", "SYS_bind", "SYS_listen",
  "SYS_accept", "SYS_accept4", "SYS_connect", "SYS_getsockname", "SYS_getpeername", "SYS_sendto",
  "SYS_recvfrom", "SYS_shutdown", "SYS_setsockopt", "SYS_getsockopt", "SYS_sendmsg", "SYS_recvmsg",
  "SYS_getpid", "SYS_getppid", "SYS_gettid", "SYS_getuid", "SYS_geteuid", "SYS_getgid", "SYS_getegid",
  "SYS_getgroups", "SYS_setgroups", "SYS_setuid", "SYS_setgid", "SYS_setreuid", "SYS_setregid",
  "SYS_setresuid", "SYS_setresgid", "SYS_getpgid", "SYS_setpgid", "SYS_getsid", "SYS_setsid", "SYS_kill",
  "SYS_tkill", "SYS_wait4", "SYS_waitid", "SYS_execve", "SYS_exit", "SYS_exit_group", "SYS_fork",
  "SYS_getrusage", "SYS_getrlimit", "SYS_setrlimit", "SYS_prlimit64", "SYS_prctl", "SYS_uname", "SYS_sysinfo",
  "SYS_sched_yield", "SYS_sched_getaffinity", "SYS_sched_setscheduler", "SYS_getrandom", "SYS_clock_gettime",
  "SYS_clock_getres", "SYS_clock_nanosleep", "SYS_nanosleep", "SYS_gettimeofday", "SYS_setitimer",
  "SYS_rt_sigaction", "SYS_rt_sigprocmask", "SYS_rt_sigpending", "SYS_rt_sigsuspend", "SYS_rt_sigreturn",
  "SYS_sigaltstack", "SYS_pause", "SYS_futex", "SYS_set_tid_address", "SYS_set_robust_list", "SYS_mmap",
  "SYS_munmap", "SYS_mremap", "SYS_mprotect", "SYS_msync", "SYS_madvise", "SYS_brk", "SYS_shmget", "SYS_shmat",
  "SYS_shmdt", "__init", "__deinit", "__proc_exit", "__cl_get_argc", "__cl_get_argv_len", "__cl_copy_argv",
  "__get_init_envfile", "__clone", "__wasm_thread_spawn", "setjmp", "longjmp",
]) handlers_template[name] = true;
