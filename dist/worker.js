// tombl/kernel/src/endpoint.ts
var as_error = (value, fallback) => value instanceof Error ? value : new Error(fallback);
function listen_endpoint(endpoint2, handlers) {
  if ("addEventListener" in endpoint2) {
    const on_message2 = (event) => handlers.message(event.data);
    const on_message_error2 = (_event) => handlers.error?.(new Error("could not deserialize endpoint message"));
    const on_error2 = (event) => {
      event.preventDefault();
      handlers.error?.(as_error(event.error, event.message || "worker failed"));
    };
    endpoint2.addEventListener("message", on_message2);
    if (handlers.error) {
      endpoint2.addEventListener("messageerror", on_message_error2);
      endpoint2.addEventListener("error", on_error2);
    }
    return () => {
      endpoint2.removeEventListener("message", on_message2);
      if (handlers.error) {
        endpoint2.removeEventListener("messageerror", on_message_error2);
        endpoint2.removeEventListener("error", on_error2);
      }
    };
  }
  const on_message = (message) => handlers.message(message);
  const on_message_error = (error) => handlers.error?.(as_error(error, "could not deserialize endpoint message"));
  const on_error = (error) => handlers.error?.(as_error(error, "worker failed"));
  endpoint2.on("message", on_message);
  if (handlers.error) {
    endpoint2.on("messageerror", on_message_error);
    endpoint2.on("error", on_error);
  }
  return () => {
    endpoint2.off("message", on_message);
    if (handlers.error) {
      endpoint2.off("messageerror", on_message_error);
      endpoint2.off("error", on_error);
    }
  };
}
function post_endpoint(endpoint2, message, transfer) {
  endpoint2.postMessage(message, transfer);
}

// tombl/kernel/src/util.ts
function assert(cond, message = "Assertation failed") {
  if (!cond) throw new Error(message);
}

// tombl/kernel/src/platform.ts
function worker_handle(endpoint2, terminate, handlers) {
  const stop_listening = listen_endpoint(endpoint2, {
    message: handlers.on_message,
    error: handlers.on_error
  });
  return {
    post: (message, transfer) => post_endpoint(endpoint2, message, transfer),
    terminate: async () => {
      stop_listening();
      await terminate();
    }
  };
}
var web = {
  async load_wasm(url) {
    const response = await fetch(url);
    const module = await WebAssembly.compileStreaming(response.clone());
    const bytes = new Uint8Array(await response.arrayBuffer());
    return { bytes, module };
  },
  spawn_worker(name, handlers) {
    const worker = new Worker(new URL("./worker.js", import.meta.url), {
      type: "module",
      name
    });
    return worker_handle(worker, () => worker.terminate(), handlers);
  },
  worker_endpoint() {
    return self;
  },
  quit() {
    self.close();
  }
};
function node(getBuiltinModule2, process2) {
  const { readFile } = getBuiltinModule2("node:fs/promises");
  const { Worker: Worker2, parentPort } = getBuiltinModule2("node:worker_threads");
  return {
    async load_wasm(url) {
      const bytes = await readFile(url);
      return { bytes, module: await WebAssembly.compile(bytes) };
    },
    spawn_worker(name, handlers) {
      const worker = new Worker2(new URL("./worker.js", import.meta.url), {
        name
      });
      return worker_handle(worker, () => worker.terminate(), handlers);
    },
    worker_endpoint() {
      assert(parentPort, "not in a worker");
      return parentPort;
    },
    quit() {
      process2.exit(0);
    }
  };
}
var process = globalThis.process;
var getBuiltinModule = process?.getBuiltinModule;
var platform = getBuiltinModule && process ? node(getBuiltinModule, process) : web;

// tombl/kernel/src/wasm_binary.ts
var WasmParseError = class extends Error {
  constructor(message, offset) {
    super(`${message} at byte ${offset}`);
    this.name = "WasmParseError";
  }
};
var text_decoder = new TextDecoder("utf-8", { fatal: true });
var Cursor = class _Cursor {
  #bytes;
  #end;
  #offset;
  constructor(bytes, offset = 0, end = bytes.length) {
    this.#bytes = bytes;
    this.#offset = offset;
    this.#end = end;
  }
  get done() {
    return this.#offset === this.#end;
  }
  get offset() {
    return this.#offset;
  }
  byte() {
    if (this.#offset === this.#end) this.fail("unexpected end of module");
    return this.#bytes[this.#offset++];
  }
  u32() {
    return Number(this.#unsigned(32));
  }
  u64() {
    return this.#unsigned(64);
  }
  #unsigned(bits) {
    let value = 0n;
    const bytes = Math.ceil(bits / 7);
    for (let i = 0; i < bytes; i++) {
      const byte = this.byte();
      const payload = byte & 127;
      const remaining = bits - i * 7;
      if (remaining < 7 && payload >= 1 << remaining) {
        this.fail(`u${bits} LEB128 overflows`);
      }
      value |= BigInt(payload) << BigInt(i * 7);
      if (!(byte & 128)) return value;
    }
    this.fail(`u${bits} LEB128 is too long`);
  }
  // Heap types can be type indices encoded as s33. Their value is immaterial
  // here, but consuming the complete, bounded encoding lets us skip table and
  // global imports without parsing unrelated type sections.
  signed33(first) {
    let byte = first;
    for (let i = 0; i < 5; i++) {
      const payload = byte & 127;
      const remaining = 33 - i * 7;
      if (!(byte & 128)) {
        if (remaining < 7) {
          const used = (1 << remaining) - 1;
          const unused = 127 ^ used;
          const sign = 1 << remaining - 1;
          const extension = payload & sign ? unused : 0;
          if ((payload & unused) !== extension) {
            this.fail("s33 LEB128 overflows");
          }
        }
        return;
      }
      if (i === 4) this.fail("s33 LEB128 is too long");
      byte = this.byte();
    }
  }
  span() {
    const length = this.u32();
    const start2 = this.#offset;
    const end = start2 + length;
    if (end > this.#end) this.fail("span extends past its section");
    this.#offset = end;
    return new _Cursor(this.#bytes, start2, end);
  }
  text() {
    try {
      return text_decoder.decode(this.view());
    } catch {
      return this.fail("name is not valid UTF-8");
    }
  }
  view() {
    return this.#bytes.subarray(this.#offset, this.#end);
  }
  expect_done(what) {
    if (!this.done) this.fail(`trailing bytes in ${what}`);
  }
  fail(message) {
    throw new WasmParseError(message, this.#offset);
  }
};
function read_memory_type(bytes) {
  const flags = bytes.byte();
  if (flags & ~7) bytes.fail("unknown memory limits flags");
  const has_maximum = !!(flags & 1);
  const shared = !!(flags & 2);
  const address = flags & 4 ? "i64" : "i32";
  const read_limit = address === "i64" ? () => bytes.u64() : () => BigInt(bytes.u32());
  const minimum = read_limit();
  const maximum = has_maximum ? read_limit() : void 0;
  return { address, minimum, maximum, shared };
}
function skip_reference_type(bytes) {
  const type = bytes.byte();
  if (type === 99 || type === 100) {
    bytes.signed33(bytes.byte());
  } else if (type < 105 || type > 116) {
    bytes.fail("invalid reference type");
  }
}
function skip_value_type(bytes) {
  const type = bytes.byte();
  if (type >= 123 && type <= 127) return;
  if (type === 99 || type === 100) {
    bytes.signed33(bytes.byte());
  } else if (type < 105 || type > 116) {
    bytes.fail("invalid value type");
  }
}
function skip_limits(bytes) {
  const flags = bytes.byte();
  if (flags & ~5) bytes.fail("unknown limits flags");
  const read_limit = flags & 4 ? () => bytes.u64() : () => bytes.u32();
  read_limit();
  if (flags & 1) read_limit();
}
function read_imports(bytes, imports) {
  const count = bytes.u32();
  for (let i = 0; i < count; i++) {
    const module = bytes.span();
    const name = bytes.span();
    switch (bytes.byte()) {
      case 0:
        bytes.u32();
        break;
      case 1:
        skip_reference_type(bytes);
        skip_limits(bytes);
        break;
      case 2:
        imports.push({
          module: module.text(),
          name: name.text(),
          type: read_memory_type(bytes)
        });
        break;
      case 3:
        skip_value_type(bytes);
        if (bytes.byte() > 1) bytes.fail("invalid global mutability");
        break;
      case 4:
        if (bytes.byte() !== 0) bytes.fail("unknown tag attribute");
        bytes.u32();
        break;
      default:
        bytes.fail("unknown import type");
    }
  }
  bytes.expect_done("import section");
}
function read_definitions(bytes, definitions) {
  const count = bytes.u32();
  for (let i = 0; i < count; i++) definitions.push(read_memory_type(bytes));
  bytes.expect_done("memory section");
}
function read_wasm_memories(module) {
  const bytes = new Cursor(module);
  const header = [0, 97, 115, 109, 1, 0, 0, 0];
  for (const expected of header) {
    if (bytes.byte() !== expected) bytes.fail("invalid WebAssembly header");
  }
  const memories = { imports: [], definitions: [] };
  let saw_imports = false;
  let saw_definitions = false;
  while (!bytes.done) {
    const id = bytes.byte();
    const section = bytes.span();
    if (id === 2) {
      if (saw_imports) bytes.fail("duplicate import section");
      saw_imports = true;
      read_imports(section, memories.imports);
    } else if (id === 5) {
      if (saw_definitions) bytes.fail("duplicate memory section");
      saw_definitions = true;
      read_definitions(section, memories.definitions);
    }
  }
  return memories;
}

// src/lowland-args.ts
var SYS_wasm_get_args = 245;
function lowland_args_import_supported(module, name, kind) {
  return module === "linux" && kind === "function" && (name === "get_args_length" || name === "get_args");
}
function lowland_args_imports(host) {
  const length = () => {
    const f = host.kernel.exports.get_args_length;
    return typeof f === "function" ? f() >>> 0 : 0;
  };
  return {
    get_args_length: length,
    get_args: (buf) => host.syscall(SYS_wasm_get_args, buf, length(), 0, 0, 0, 0)
  };
}

// src/wali/memory.ts
var PAGE = 4096;
var WASM_PAGE = 65536;
var MAGIC = 1229734231;
var BITMAP_OFFSET = PAGE;
var BITMAP_BYTES = 4294967296 / PAGE / 8;
var STATE_BYTES = BITMAP_OFFSET + BITMAP_BYTES;
var AddressSpace = class {
  constructor(memory, heap_base) {
    this.memory = memory;
    this.base = align_up(heap_base >>> 0, PAGE);
  }
  base;
  buffer = null;
  i32;
  bitmap;
  u8;
  /** Fresh views of the memory, after a refresh if `end` lies past them. */
  view(end = 0) {
    let b = this.memory.buffer;
    if (end > b.byteLength) {
      this.memory.grow(0);
      b = this.memory.buffer;
    }
    if (b !== this.buffer) {
      this.buffer = b;
      this.u8 = new Uint8Array(b);
      this.i32 = new Int32Array(b, this.base, BITMAP_OFFSET / 4);
      this.bitmap = new Int32Array(b, this.base + BITMAP_OFFSET, BITMAP_BYTES / 4);
    }
    return this.u8;
  }
  size_pages() {
    return Math.floor(this.view().byteLength / PAGE);
  }
  /** Sets the state up once per memory; threads and later calls find it. */
  init() {
    const need = this.base + STATE_BYTES;
    if (this.memory.buffer.byteLength < need) {
      this.memory.grow(Math.ceil((need - this.memory.buffer.byteLength) / WASM_PAGE));
    }
    this.view(need);
    const s = this.i32;
    if (Atomics.load(s, 0) === MAGIC) return;
    this.bitmap.fill(0);
    const used = need / PAGE;
    this.mark(0, used, true);
    s[2] = this.size_pages();
    s[3] = used;
    Atomics.store(s, 0, MAGIC);
  }
  lock() {
    const s = this.i32;
    let c = Atomics.compareExchange(s, 1, 0, 1);
    if (c === 0) return;
    for (; ; ) {
      if (c === 2 || Atomics.compareExchange(s, 1, 1, 2) !== 0) Atomics.wait(s, 1, 2);
      c = Atomics.compareExchange(s, 1, 0, 2);
      if (c === 0) return;
    }
  }
  unlock() {
    if (Atomics.exchange(this.i32, 1, 0) === 2) Atomics.notify(this.i32, 1, 1);
  }
  mark(first, count, used) {
    const m = this.bitmap;
    let p = first;
    const end = first + count;
    while (p < end) {
      if ((p & 31) === 0 && end - p >= 32) {
        m[p >>> 5] = used ? -1 : 0;
        p += 32;
        continue;
      }
      if (used) m[p >>> 5] |= 1 << (p & 31);
      else m[p >>> 5] &= ~(1 << (p & 31));
      p++;
    }
  }
  is_free(first, count) {
    const m = this.bitmap;
    for (let p = first; p < first + count; p++) if (m[p >>> 5] & 1 << (p & 31)) return false;
    return true;
  }
  /** Accounts for growth by other code (a module's own memory.grow): that memory is in use. */
  catch_up() {
    const s = this.i32;
    const size = this.size_pages();
    if (size > s[2]) {
      this.mark(s[2], size - s[2], true);
      s[2] = size;
    }
  }
  /** Grows the memory so that `pages` 4 KiB pages exist. Returns false when it cannot. */
  grow_to(pages) {
    const s = this.i32;
    const have = s[2];
    if (pages <= have) return true;
    const bytes = this.memory.buffer.byteLength;
    const want = Math.ceil((pages * PAGE - bytes) / WASM_PAGE);
    try {
      this.memory.grow(want);
    } catch {
      return false;
    }
    this.view();
    s[2] = this.size_pages();
    return true;
  }
  /**
   * Allocates `count` pages and returns the address, or 0. `dirty` is set to
   * whether the range may hold old data (anonymous mappings must be zeroed).
   */
  alloc(count, out) {
    this.lock();
    try {
      this.view();
      this.catch_up();
      const s = this.i32;
      const top = s[2];
      const m = this.bitmap;
      let run = 0;
      let start2 = 0;
      let p = s[3];
      while (p < top) {
        const w = m[p >>> 5];
        if ((p & 31) === 0) {
          if (w === -1) {
            run = 0;
            p += 32;
            continue;
          }
          if (w === 0 && p + 32 <= top) {
            if (run === 0) start2 = p;
            run += 32;
            p += 32;
            if (run >= count) break;
            continue;
          }
        }
        if (w & 1 << (p & 31)) run = 0;
        else {
          if (run === 0) start2 = p;
          if (++run >= count) break;
        }
        p++;
      }
      if (run < count) {
        if (run === 0 || start2 + run !== top) start2 = top;
        if (!this.grow_to(start2 + count)) return 0;
      }
      out.dirty = start2 < top;
      this.mark(start2, count, true);
      if (start2 === s[3]) s[3] = start2 + count;
      return start2 * PAGE;
    } finally {
      this.unlock();
    }
  }
  /** Claims a fixed range (MAP_FIXED), growing the memory as needed. */
  claim(addr, count, replace) {
    this.lock();
    try {
      this.view();
      this.catch_up();
      const first = addr / PAGE;
      if (!replace && !this.is_free(first, Math.min(count, Math.max(0, this.i32[2] - first)))) return false;
      if (!this.grow_to(first + count)) return false;
      this.view();
      this.mark(first, count, true);
      return true;
    } finally {
      this.unlock();
    }
  }
  /** Tries to extend an allocation in place. */
  extend(addr, old_count, new_count) {
    this.lock();
    try {
      this.view();
      this.catch_up();
      const first = addr / PAGE + old_count;
      const extra = new_count - old_count;
      const top = this.i32[2];
      const inside = Math.max(0, Math.min(extra, top - first));
      if (!this.is_free(first, inside)) return false;
      if (!this.grow_to(first + extra)) return false;
      this.view();
      this.mark(first, extra, true);
      return true;
    } finally {
      this.unlock();
    }
  }
  free(addr, count) {
    const first = addr / PAGE;
    if (first < (this.base + STATE_BYTES) / PAGE) return;
    this.lock();
    try {
      this.view();
      const top = this.i32[2];
      const n = Math.min(count, top - first);
      if (n <= 0) return;
      this.mark(first, n, false);
      if (first < this.i32[3]) this.i32[3] = first;
    } finally {
      this.unlock();
    }
  }
};
function align_up(x, a) {
  return Math.ceil(x / a) * a;
}

// src/wali/bridge.ts
var NR = {
  getcwd: 17,
  eventfd2: 19,
  epoll_create1: 20,
  epoll_ctl: 21,
  epoll_pwait: 22,
  dup: 23,
  dup3: 24,
  fcntl64: 25,
  inotify_init1: 26,
  inotify_add_watch: 27,
  inotify_rm_watch: 28,
  ioctl: 29,
  flock: 32,
  mknodat: 33,
  umount2: 39,
  mount: 40,
  pivot_root: 41,
  mkdirat: 34,
  unlinkat: 35,
  symlinkat: 36,
  linkat: 37,
  statfs64: 43,
  fstatfs64: 44,
  ftruncate64: 46,
  faccessat: 48,
  chdir: 49,
  fchdir: 50,
  chroot: 51,
  fchmod: 52,
  fchmodat: 53,
  fchownat: 54,
  fchown: 55,
  openat: 56,
  close: 57,
  pipe2: 59,
  getdents64: 61,
  llseek: 62,
  read: 63,
  write: 64,
  readv: 65,
  writev: 66,
  pread64: 67,
  pwrite64: 68,
  sendfile64: 71,
  splice: 76,
  readlinkat: 78,
  fsync: 82,
  fdatasync: 83,
  exit: 93,
  exit_group: 94,
  waitid: 95,
  set_tid_address: 96,
  setitimer: 103,
  sched_setscheduler: 119,
  sched_getaffinity: 123,
  sched_yield: 124,
  kill: 129,
  tkill: 130,
  sigaltstack: 132,
  rt_sigsuspend: 133,
  rt_sigaction: 134,
  rt_sigprocmask: 135,
  rt_sigpending: 136,
  setregid: 143,
  setgid: 144,
  setreuid: 145,
  setuid: 146,
  setresuid: 147,
  setresgid: 149,
  setpgid: 154,
  getpgid: 155,
  getsid: 156,
  setsid: 157,
  getgroups: 158,
  setgroups: 159,
  uname: 160,
  getrusage: 165,
  umask: 166,
  prctl: 167,
  getpid: 172,
  getppid: 173,
  getuid: 174,
  geteuid: 175,
  getgid: 176,
  getegid: 177,
  gettid: 178,
  sysinfo: 179,
  socket: 198,
  socketpair: 199,
  bind: 200,
  listen: 201,
  accept: 202,
  connect: 203,
  getsockname: 204,
  getpeername: 205,
  sendto: 206,
  recvfrom: 207,
  setsockopt: 208,
  getsockopt: 209,
  shutdown: 210,
  sendmsg: 211,
  recvmsg: 212,
  clone: 220,
  execve: 221,
  accept4: 242,
  wasm_get_args: 245,
  wait4: 260,
  prlimit64: 261,
  renameat2: 276,
  getrandom: 278,
  memfd_create: 279,
  statx: 291,
  clock_gettime64: 403,
  clock_getres_time64: 406,
  clock_nanosleep_time64: 407,
  utimensat_time64: 412,
  pselect6_time64: 413,
  ppoll_time64: 414,
  futex_time64: 422,
  faccessat2: 439,
  // xattrs
  setxattr: 5,
  lsetxattr: 6,
  fsetxattr: 7,
  getxattr: 8,
  lgetxattr: 9,
  fgetxattr: 10,
  listxattr: 11,
  llistxattr: 12,
  flistxattr: 13
};
var AT_FDCWD = -100;
var AT_SYMLINK_NOFOLLOW = 256;
var AT_REMOVEDIR = 512;
var AT_EMPTY_PATH = 4096;
var O_LARGEFILE = 32768;
var STATX_BASIC_STATS = 2047;
var ENOMEM = 12;
var EINVAL = 22;
var ENOSYS = 38;
var CLONE_VM = 256;
var CLONE_FS = 512;
var CLONE_FILES = 1024;
var CLONE_SIGHAND = 2048;
var CLONE_THREAD = 65536;
var CLONE_SYSVSEM = 262144;
var CLONE_SETTLS = 524288;
var CLONE_PARENT_SETTID = 1048576;
var CLONE_CHILD_CLEARTID = 2097152;
var CLONE_CHILD_SETTID = 16777216;
var CLONE_PIDFD = 4096;
var MAP_SHARED = 1;
var MAP_FIXED = 16;
var MAP_ANONYMOUS = 32;
var MAP_FIXED_NOREPLACE = 1048576;
var PROT_WRITE = 2;
var MREMAP_MAYMOVE = 1;
var MREMAP_FIXED = 2;
var MADV_DONTNEED = 4;
var SIGCHLD = 17;
var SIGPOLL = 29;
var THREAD_ENTRY = 2147483648;
var wali_modules = /* @__PURE__ */ new WeakMap();
function is_wali_module(module) {
  let v = wali_modules.get(module);
  if (v === void 0) {
    v = WebAssembly.Module.imports(module).some((i) => i.module === "wali");
    wali_modules.set(module, v);
  }
  return v;
}
function wali_import_supported(module, name, kind) {
  return module === "wali" && kind === "function" && Object.hasOwn(handlers_template, name);
}
var handlers_template = {};
function wali_process(host) {
  const { memory, module } = host.context;
  const kernel = host.kernel.exports;
  const K = (nr, a = 0, b = 0, c = 0, d = 0, e = 0, f = 0) => host.syscall(nr, a | 0, b | 0, c | 0, d | 0, e | 0, f | 0);
  const R = (x) => BigInt(x);
  const exports = () => host.instance().exports;
  let space = null;
  const as = () => {
    if (space) return space;
    const ex = exports();
    const hb = ex.__heap_base instanceof WebAssembly.Global ? ex.__heap_base.value >>> 0 : memory.buffer.byteLength;
    space = new AddressSpace(memory, hb);
    space.init();
    return space;
  };
  let buf = null;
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
  const p32 = (x) => x >>> 0;
  const ld32 = (a) => (mem(p32(a) + 4), dv.getInt32(p32(a), true));
  const ldu32 = (a) => (mem(p32(a) + 4), dv.getUint32(p32(a), true));
  const ld64 = (a) => (mem(p32(a) + 8), dv.getBigInt64(p32(a), true));
  const st32 = (a, v) => (mem(p32(a) + 4), dv.setInt32(p32(a), v, true));
  const st16 = (a, v) => (mem(p32(a) + 2), dv.setUint16(p32(a), v, true));
  const ld16 = (a) => (mem(p32(a) + 2), dv.getUint16(p32(a), true));
  const st64 = (a, v) => (mem(p32(a) + 8), dv.setBigInt64(p32(a), v, true));
  const st64n = (a, v) => st64(a, BigInt(Math.trunc(v)));
  const zero = (a, n) => (mem(p32(a) + n), u8.fill(0, p32(a), p32(a) + n));
  const copy = (to, from, n) => (mem(Math.max(p32(to), p32(from)) + n), u8.copyWithin(p32(to), p32(from), p32(from) + n));
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const cstr = (a) => {
    mem();
    const s = p32(a);
    let e = s;
    while (e < u8.length && u8[e] !== 0) e++;
    return dec.decode(u8.slice(s, e));
  };
  const put = (a, bytes) => (mem(p32(a) + bytes.length), u8.set(bytes, p32(a)));
  const lo = (x) => Number(BigInt.asUintN(32, x)) | 0;
  const hi = (x) => Number(BigInt.asIntN(32, x >> 32n));
  const i32 = (x) => Number(BigInt.asIntN(32, x));
  const SCRATCH = 64 * 1024;
  let scratch = 0;
  let scratch_top = 0;
  const salloc = (n) => {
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
  const scoped = (f) => {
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
  const sstr = (s) => {
    const b = enc.encode(s);
    const a = salloc(b.length + 1);
    put(a, b);
    st8(a + b.length, 0);
    return a;
  };
  const st8 = (a, v) => (mem(p32(a) + 1), u8[p32(a)] = v);
  const shared_maps = [];
  const writeback = (m, from, to) => {
    let done = from;
    while (done < to) {
      const n = K(NR.pwrite64, m.fd, m.addr + done, Math.min(to - done, 1 << 24), lo(m.off + BigInt(done)), hi(m.off + BigInt(done)));
      if (n <= 0) break;
      done += n;
    }
  };
  const sync_range = (addr, len, drop) => {
    const a = p32(addr), e = a + len;
    for (let i = shared_maps.length - 1; i >= 0; i--) {
      const m = shared_maps[i];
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
  let argv = [];
  let envp = [];
  let have_args = false;
  const load_args = () => {
    if (have_args) return;
    have_args = true;
    const f = kernel.get_args_length;
    let size = typeof f === "function" ? f() >>> 0 : 0;
    if (!size) size = 4 * 65536;
    const pages = Math.ceil(size / PAGE);
    const space2 = as();
    const at = space2.alloc(pages, { dirty: false });
    if (!at) return;
    try {
      if (K(NR.wasm_get_args, at, size) < 0) return;
      const envc = ld32(at + 4), argc = ld32(at + 8);
      const av = ldu32(at + 12), ev = ldu32(at + 16);
      const bytes = (p) => {
        mem();
        const s = p32(p);
        let e = s;
        while (e < u8.length && u8[e] !== 0) e++;
        return u8.slice(s, e);
      };
      argv = Array.from({ length: argc }, (_, i) => bytes(ldu32(av + 4 * i)));
      envp = Array.from({ length: envc }, (_, i) => bytes(ldu32(ev + 4 * i)));
    } finally {
      space2.free(at, pages);
    }
  };
  let env_fd = -1;
  let env_path = "";
  let env_reader = -1;
  const env_file = () => scoped(() => {
    let fd = K(
      NR.memfd_create,
      sstr("wali-env"),
      1
      /* MFD_CLOEXEC */
    );
    const O_TMPFILE_RDWR_CLOEXEC = 4259840 | 2 | 524288;
    for (const dir of ["/dev/shm", "/tmp"]) {
      if (fd >= 0) break;
      fd = K(NR.openat, AT_FDCWD, sstr(dir), O_TMPFILE_RDWR_CLOEXEC, 384);
    }
    return fd;
  });
  const close_env = () => {
    if (env_fd >= 0) K(NR.close, env_fd);
    env_fd = -1;
    env_reader = -1;
  };
  const siginfo_handler = (fn, sig) => scoped(() => {
    const kinfo = salloc(128), info = salloc(128), uc = salloc(1024);
    const r = kernel.copy_siginfo(kinfo);
    zero(info, 128);
    zero(uc, 1024);
    if (r === 0) {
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
    const table = exports().__indirect_function_table;
    const f = table.get(fn >>> 0);
    f(sig, info, uc);
    return r;
  });
  const makedev = (major, minor) => BigInt(major & 4294963200) << 32n | BigInt(major & 4095) << 8n | BigInt(minor & 4294967040) << 12n | BigInt(minor & 255);
  const statx_to_stat = (sx, st) => {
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
    const ts = (dst, src) => {
      st64(dst, ld64(src));
      st64n(dst + 8, ldu32(src + 8));
    };
    ts(st + 72, sx + 64);
    ts(st + 88, sx + 112);
    ts(st + 104, sx + 96);
  };
  const do_stat = (dirfd, path, flags, st) => scoped(() => {
    const sx = salloc(256);
    const r = K(NR.statx, dirfd, path, flags, STATX_BASIC_STATS, sx);
    if (r < 0) return r;
    statx_to_stat(sx, st);
    return 0;
  });
  const tv_to_ts = (tv, ts) => {
    st64(ts, ld64(tv));
    st64(ts + 8, ld64(tv + 8) * 1000n);
  };
  const rusage_out = (k, w) => {
    zero(w, 144);
    st64n(w + 0, ld32(k + 0));
    st64n(w + 8, ld32(k + 4));
    st64n(w + 16, ld32(k + 8));
    st64n(w + 24, ld32(k + 12));
    for (let i = 0; i < 14; i++) st64n(w + 32 + 8 * i, ld32(k + 16 + 4 * i));
  };
  const siginfo_out = (k, w) => {
    zero(w, 128);
    for (const o of [0, 4, 8]) st32(w + o, ld32(k + o));
    st32(w + 16, ld32(k + 12));
    st32(w + 20, ld32(k + 16));
    st32(w + 24, ld32(k + 20));
    st64n(w + 32, ld32(k + 24));
    st64n(w + 40, ld32(k + 28));
  };
  const epoll_wait = (epfd, events, max, timeout, sigmask, sigsetsize) => scoped(() => {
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
  const msg_in = (w, k, kctl) => {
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
  const msg_out = (k, w) => {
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
          st32(w + 32, ld32(w + 32) | 8);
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
  const mmap = (addr, len, prot, flags, fd, off) => {
    const length = p32(len);
    if (length === 0) return R(-EINVAL);
    const pages = Math.ceil(length / PAGE);
    const space2 = as();
    let at;
    let dirty = true;
    if (flags & (MAP_FIXED | MAP_FIXED_NOREPLACE)) {
      at = p32(addr);
      if (at % PAGE) return R(-EINVAL);
      if (!space2.claim(at, pages, !(flags & MAP_FIXED_NOREPLACE))) return R(flags & MAP_FIXED_NOREPLACE ? -17 : -ENOMEM);
    } else {
      const out = { dirty: false };
      at = space2.alloc(pages, out);
      if (!at) return R(-ENOMEM);
      dirty = out.dirty;
    }
    if (flags & MAP_ANONYMOUS) {
      if (dirty) zero(at, pages * PAGE);
      return BigInt(at);
    }
    let done = 0;
    while (done < length) {
      const o = off + BigInt(done);
      const n = K(NR.pread64, fd, at + done, Math.min(length - done, 1 << 24), lo(o), hi(o));
      if (n < 0) {
        space2.free(at, pages);
        return R(n);
      }
      if (n === 0) break;
      done += n;
    }
    if (dirty || done < length) zero(at + done, pages * PAGE - done);
    if (flags & MAP_SHARED && prot & PROT_WRITE) {
      const dup = K(NR.fcntl64, fd, 1030, 0);
      if (dup >= 0) shared_maps.push({ addr: at, len: length, fd: dup, off });
    }
    return BigInt(at);
  };
  const munmap = (addr, len) => {
    const a = p32(addr), length = p32(len);
    if (a % PAGE || length === 0) return R(-EINVAL);
    sync_range(a, length, true);
    as().free(a, Math.ceil(length / PAGE));
    return 0n;
  };
  const mremap = (old, old_len, new_len, flags, new_addr) => {
    const a = p32(old);
    const op = Math.ceil(p32(old_len) / PAGE), np = Math.ceil(p32(new_len) / PAGE);
    if (a % PAGE || np === 0) return R(-EINVAL);
    if (flags & MREMAP_FIXED) return R(-EINVAL);
    const space2 = as();
    if (np <= op) {
      if (np < op) space2.free(a + np * PAGE, op - np);
      return BigInt(a);
    }
    if (op && space2.extend(a, op, np)) {
      zero(a + op * PAGE, (np - op) * PAGE);
      return BigInt(a);
    }
    if (!(flags & MREMAP_MAYMOVE)) return R(-ENOMEM);
    const out = { dirty: false };
    const to = space2.alloc(np, out);
    if (!to) return R(-ENOMEM);
    copy(to, a, p32(old_len));
    if (out.dirty) zero(to + p32(old_len), np * PAGE - p32(old_len));
    for (const m of shared_maps) if (m.addr === a) m.addr = to;
    space2.free(a, op);
    return BigInt(to);
  };
  const sets_sp = WebAssembly.Module.exports(module).some((e) => e.name === "__lot_clone_sets_sp");
  const sys = {
    // files
    SYS_read: (fd, b, n) => R(K(NR.read, fd, b, n)),
    SYS_write: (fd, b, n) => R(K(NR.write, fd, b, n)),
    SYS_readv: (fd, v, n) => R(K(NR.readv, fd, v, n)),
    SYS_writev: (fd, v, n) => R(K(NR.writev, fd, v, n)),
    SYS_pread64: (fd, b, n, o) => R(K(NR.pread64, fd, b, n, lo(o), hi(o))),
    SYS_pwrite64: (fd, b, n, o) => R(K(NR.pwrite64, fd, b, n, lo(o), hi(o))),
    SYS_open: (path, flags, mode) => sys.SYS_openat(AT_FDCWD, path, flags, mode),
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
    SYS_lseek: (fd, off, whence) => scoped(() => {
      const res = salloc(8);
      const r = K(NR.llseek, fd, hi(off), lo(off), res, whence);
      return r < 0 ? R(r) : ld64(res);
    }),
    SYS_dup: (fd) => R(K(NR.dup, fd)),
    SYS_dup2: (a, b) => {
      if (a === b) {
        const r = K(NR.fcntl64, a, 1, 0);
        return R(r < 0 ? r : b);
      }
      return R(K(NR.dup3, a, b, 0));
    },
    SYS_dup3: (a, b, f) => R(K(NR.dup3, a, b, f)),
    SYS_fcntl: (fd, cmd, arg) => {
      const c = cmd === 5 ? 12 : cmd === 6 ? 13 : cmd === 7 ? 14 : cmd;
      return R(K(NR.fcntl64, fd, c, i32(arg)));
    },
    SYS_pipe: (p) => R(K(NR.pipe2, p, 0)),
    SYS_pipe2: (p, f) => R(K(NR.pipe2, p, f)),
    SYS_ioctl: (fd, req, arg) => R(K(NR.ioctl, fd, req, arg)),
    SYS_flock: (fd, op) => R(K(NR.flock, fd, op)),
    SYS_fsync: (fd) => R(K(NR.fsync, fd)),
    SYS_fdatasync: (fd) => R(K(NR.fdatasync, fd)),
    SYS_ftruncate: (fd, len) => R(K(NR.ftruncate64, fd, lo(len), hi(len))),
    SYS_fadvise: () => 0n,
    SYS_getdents64: (fd, d, n) => R(K(NR.getdents64, fd, d, n)),
    SYS_sendfile: (out, inp, off, n) => R(K(NR.sendfile64, out, inp, off, n)),
    SYS_splice: (a, ao, b, bo, n, f) => R(K(NR.splice, a, ao, b, bo, n, f)),
    // metadata
    SYS_stat: (path, st) => R(do_stat(AT_FDCWD, path, 0, st)),
    SYS_lstat: (path, st) => R(do_stat(AT_FDCWD, path, AT_SYMLINK_NOFOLLOW, st)),
    SYS_fstat: (fd, st) => R(scoped(() => do_stat(fd, sstr(""), AT_EMPTY_PATH, st))),
    SYS_newfstatat: (dirfd, path, st, flags) => R(do_stat(dirfd, path, flags, st)),
    SYS_statx: (dirfd, path, flags, mask, buf2) => R(K(NR.statx, dirfd, path, flags, mask, buf2)),
    SYS_statfs: (path, buf2) => R(statfs(NR.statfs64, path, buf2)),
    SYS_fstatfs: (fd, buf2) => R(statfs(NR.fstatfs64, fd, buf2)),
    SYS_access: (path, mode) => R(K(NR.faccessat, AT_FDCWD, path, mode)),
    SYS_faccessat: (dirfd, path, mode, flags) => R(flags ? K(NR.faccessat2, dirfd, path, mode, flags) : K(NR.faccessat, dirfd, path, mode)),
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
    SYS_mount: (src, dst, type, flags, data) => R(K(NR.mount, src, dst, type, lo(flags), data)),
    SYS_umount2: (p, f) => R(K(NR.umount2, p, f)),
    SYS_pivot_root: (n, o) => R(K(NR.pivot_root, n, o)),
    SYS_mkdir: (p, m) => R(K(NR.mkdirat, AT_FDCWD, p, m)),
    SYS_mkdirat: (d, p, m) => R(K(NR.mkdirat, d, p, m)),
    SYS_mknodat: (d, p, m, dev) => {
      const major = Number(dev >> 32n & 0xfffff000n | dev >> 8n & 0xfffn);
      const minor = Number(dev >> 12n & 0xffffff00n | dev & 0xffn);
      return R(K(NR.mknodat, d, p, m, minor & 255 | major << 8 | (minor & ~255) << 12));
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
    SYS_poll: (fds, nfds, timeout) => scoped(() => {
      let ts = 0;
      if (timeout >= 0) {
        ts = salloc(16);
        st64n(ts, Math.floor(timeout / 1e3));
        st64n(ts + 8, timeout % 1e3 * 1e6);
      }
      return R(K(NR.ppoll_time64, fds, i32(nfds), ts, 0, 8));
    }),
    SYS_ppoll: (fds, nfds, ts, mask, size) => R(K(NR.ppoll_time64, fds, i32(nfds), ts, mask, size)),
    SYS_select: (n, r, w, e, tv) => scoped(() => {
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
    SYS_epoll_ctl: (epfd, op, fd, ev) => scoped(() => {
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
    SYS_sendmsg: (fd, msg, flags) => scoped(() => {
      const k = salloc(28);
      const ctl = salloc(Math.max(16, ldu32(msg + 24)));
      msg_in(msg, k, ctl);
      return R(K(NR.sendmsg, fd, k, flags));
    }),
    SYS_recvmsg: (fd, msg, flags) => scoped(() => {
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
    SYS_wait4: (pid, status, options, ru) => scoped(() => {
      const k = ru ? salloc(72) : 0;
      const r = K(NR.wait4, pid, status, options, k);
      if (ru && r >= 0) rusage_out(k, ru);
      return R(r);
    }),
    SYS_waitid: (type, id, info, options, ru) => scoped(() => {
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
    SYS_getrusage: (who, ru) => scoped(() => {
      const k = salloc(72);
      const r = K(NR.getrusage, who, k);
      if (r >= 0) rusage_out(k, ru);
      return R(r);
    }),
    SYS_getrlimit: (res, rl) => R(K(NR.prlimit64, 0, res, 0, rl)),
    SYS_setrlimit: (res, rl) => R(K(NR.prlimit64, 0, res, rl, 0)),
    SYS_prlimit64: (pid, res, n, o) => R(K(NR.prlimit64, pid, res, n, o)),
    SYS_prctl: (op, a, b, c, d) => R(K(NR.prctl, op, i32(a), i32(b), i32(c), i32(d))),
    SYS_uname: (u) => R(K(NR.uname, u)),
    SYS_sysinfo: (info) => scoped(() => {
      const k = salloc(64);
      const r = K(NR.sysinfo, k);
      if (r < 0) return R(r);
      zero(info, 112);
      for (let i = 0; i < 10; i++) st64n(info + 8 * i, ldu32(k + 4 * i));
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
    SYS_nanosleep: (req, rem) => R(K(NR.clock_nanosleep_time64, 1, 0, req, rem)),
    SYS_gettimeofday: (tv, tz) => scoped(() => {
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
    SYS_setitimer: (which, nv, ov) => scoped(() => {
      const kn = nv ? salloc(16) : 0, ko = ov ? salloc(16) : 0;
      if (nv) for (let i = 0; i < 4; i++) st32(kn + 4 * i, i32(ld64(nv + 8 * i)));
      const r = K(NR.setitimer, which, kn, ko);
      if (ov && r >= 0) for (let i = 0; i < 4; i++) st64n(ov + 8 * i, ld32(ko + 4 * i));
      return R(r);
    }),
    // signals
    SYS_rt_sigaction: (sig, act, old, size) => scoped(() => {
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
    SYS_mmap: (a, l, p, f, fd, o) => mmap(a, l, p, f, fd, o),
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
    SYS_shmdt: () => R(-ENOSYS)
  };
  const statfs = (nr, target, out) => scoped(() => {
    const k = salloc(88);
    let r = K(nr, target, 88, k);
    if (r === -EINVAL) r = K(nr, target, 84, k);
    if (r < 0) return r;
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
  const utimes = (dirfd, path, tv) => scoped(() => {
    let ts = 0;
    if (tv) {
      ts = salloc(32);
      tv_to_ts(tv, ts);
      tv_to_ts(tv + 16, ts + 16);
    }
    return K(NR.utimensat_time64, dirfd, path, ts, 0);
  });
  const sockopt = (level, name) => level === 1 && (name === 20 || name === 21) ? name + 46 : name;
  const aux = {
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
      const parts = [];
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
      let f = flags & ~CLONE_SETTLS;
      if (f & CLONE_VM && !sets_sp && !(f & CLONE_THREAD)) f &= ~CLONE_VM;
      return K(NR.clone, fn, arg, f, ptid, ctid, 0);
    },
    __wasm_thread_spawn: (fn, arg) => {
      const flags = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM;
      return K(NR.clone, fn | THREAD_ENTRY | 0, arg, flags, 0, 0, 0);
    },
    // No unwinding across the host: setjmp returns once; longjmp ends the process.
    setjmp: () => 0,
    longjmp: () => {
      console.error("wali: longjmp is not supported; exiting");
      aux.__proc_exit(134);
    }
  };
  const wali = {};
  for (const [k, v] of Object.entries(sys)) wali[k] = v;
  for (const [k, v] of Object.entries(aux)) wali[k] = v;
  return {
    imports: { wali },
    entry(fn, arg) {
      if (!(fn & THREAD_ENTRY)) return void 0;
      return () => {
        const table = exports().__indirect_function_table;
        const f = table.get((fn & ~THREAD_ENTRY) >>> 0);
        f(K(NR.gettid), arg);
        K(NR.exit, 0);
      };
    },
    siginfo_handler
  };
}
for (const name of [
  "SYS_read",
  "SYS_write",
  "SYS_readv",
  "SYS_writev",
  "SYS_pread64",
  "SYS_pwrite64",
  "SYS_open",
  "SYS_openat",
  "SYS_close",
  "SYS_lseek",
  "SYS_dup",
  "SYS_dup2",
  "SYS_dup3",
  "SYS_fcntl",
  "SYS_pipe",
  "SYS_pipe2",
  "SYS_ioctl",
  "SYS_flock",
  "SYS_fsync",
  "SYS_fdatasync",
  "SYS_ftruncate",
  "SYS_fadvise",
  "SYS_getdents64",
  "SYS_sendfile",
  "SYS_splice",
  "SYS_stat",
  "SYS_lstat",
  "SYS_fstat",
  "SYS_newfstatat",
  "SYS_statx",
  "SYS_statfs",
  "SYS_fstatfs",
  "SYS_access",
  "SYS_faccessat",
  "SYS_faccessat2",
  "SYS_readlink",
  "SYS_readlinkat",
  "SYS_chmod",
  "SYS_fchmod",
  "SYS_fchmodat",
  "SYS_chown",
  "SYS_lchown",
  "SYS_fchown",
  "SYS_fchownat",
  "SYS_utimensat",
  "SYS_utimes",
  "SYS_futimesat",
  "SYS_umask",
  "SYS_fgetxattr",
  "SYS_fsetxattr",
  "SYS_flistxattr",
  "SYS_lgetxattr",
  "SYS_lsetxattr",
  "SYS_listxattr",
  "SYS_llistxattr",
  "SYS_getcwd",
  "SYS_chdir",
  "SYS_fchdir",
  "SYS_chroot",
  "SYS_mount",
  "SYS_umount2",
  "SYS_pivot_root",
  "SYS_mkdir",
  "SYS_mkdirat",
  "SYS_mknodat",
  "SYS_rmdir",
  "SYS_unlink",
  "SYS_unlinkat",
  "SYS_rename",
  "SYS_renameat",
  "SYS_renameat2",
  "SYS_link",
  "SYS_linkat",
  "SYS_symlink",
  "SYS_symlinkat",
  "SYS_poll",
  "SYS_ppoll",
  "SYS_select",
  "SYS_pselect6",
  "SYS_epoll_create",
  "SYS_epoll_create1",
  "SYS_epoll_ctl",
  "SYS_epoll_wait",
  "SYS_epoll_pwait",
  "SYS_eventfd",
  "SYS_eventfd2",
  "SYS_inotify_init",
  "SYS_inotify_init1",
  "SYS_inotify_add_watch",
  "SYS_inotify_rm_watch",
  "SYS_socket",
  "SYS_socketpair",
  "SYS_bind",
  "SYS_listen",
  "SYS_accept",
  "SYS_accept4",
  "SYS_connect",
  "SYS_getsockname",
  "SYS_getpeername",
  "SYS_sendto",
  "SYS_recvfrom",
  "SYS_shutdown",
  "SYS_setsockopt",
  "SYS_getsockopt",
  "SYS_sendmsg",
  "SYS_recvmsg",
  "SYS_getpid",
  "SYS_getppid",
  "SYS_gettid",
  "SYS_getuid",
  "SYS_geteuid",
  "SYS_getgid",
  "SYS_getegid",
  "SYS_getgroups",
  "SYS_setgroups",
  "SYS_setuid",
  "SYS_setgid",
  "SYS_setreuid",
  "SYS_setregid",
  "SYS_setresuid",
  "SYS_setresgid",
  "SYS_getpgid",
  "SYS_setpgid",
  "SYS_getsid",
  "SYS_setsid",
  "SYS_kill",
  "SYS_tkill",
  "SYS_wait4",
  "SYS_waitid",
  "SYS_execve",
  "SYS_exit",
  "SYS_exit_group",
  "SYS_fork",
  "SYS_getrusage",
  "SYS_getrlimit",
  "SYS_setrlimit",
  "SYS_prlimit64",
  "SYS_prctl",
  "SYS_uname",
  "SYS_sysinfo",
  "SYS_sched_yield",
  "SYS_sched_getaffinity",
  "SYS_sched_setscheduler",
  "SYS_getrandom",
  "SYS_clock_gettime",
  "SYS_clock_getres",
  "SYS_clock_nanosleep",
  "SYS_nanosleep",
  "SYS_gettimeofday",
  "SYS_setitimer",
  "SYS_rt_sigaction",
  "SYS_rt_sigprocmask",
  "SYS_rt_sigpending",
  "SYS_rt_sigsuspend",
  "SYS_rt_sigreturn",
  "SYS_sigaltstack",
  "SYS_pause",
  "SYS_futex",
  "SYS_set_tid_address",
  "SYS_set_robust_list",
  "SYS_mmap",
  "SYS_munmap",
  "SYS_mremap",
  "SYS_mprotect",
  "SYS_msync",
  "SYS_madvise",
  "SYS_brk",
  "SYS_shmget",
  "SYS_shmat",
  "SYS_shmdt",
  "__init",
  "__deinit",
  "__proc_exit",
  "__cl_get_argc",
  "__cl_get_argv_len",
  "__cl_copy_argv",
  "__get_init_envfile",
  "__clone",
  "__wasm_thread_spawn",
  "setjmp",
  "longjmp"
]) handlers_template[name] = true;

// src/wali/wasi.ts
var NR2 = {
  getcwd: 17,
  dup3: 24,
  fcntl64: 25,
  ioctl: 29,
  mkdirat: 34,
  unlinkat: 35,
  symlinkat: 36,
  linkat: 37,
  ftruncate64: 46,
  flock: 32,
  faccessat: 48,
  chdir: 49,
  fchmodat: 53,
  fchmod: 52,
  openat: 56,
  close: 57,
  pipe2: 59,
  getdents64: 61,
  llseek: 62,
  read: 63,
  write: 64,
  readv: 65,
  writev: 66,
  pread64: 67,
  pwrite64: 68,
  readlinkat: 78,
  fsync: 82,
  fdatasync: 83,
  exit: 93,
  exit_group: 94,
  waitid: 95,
  sched_yield: 124,
  kill: 129,
  setpgid: 154,
  setsid: 157,
  umask: 166,
  getpid: 172,
  getppid: 173,
  shutdown: 210,
  clone: 220,
  execve: 221,
  accept4: 242,
  wasm_get_args: 245,
  wait4: 260,
  renameat2: 276,
  getrandom: 278,
  statx: 291,
  clock_gettime64: 403,
  clock_nanosleep_time64: 407,
  utimensat_time64: 412,
  ppoll_time64: 414
};
var AT_FDCWD2 = -100;
var AT_SYMLINK_NOFOLLOW2 = 256;
var AT_REMOVEDIR2 = 512;
var AT_SYMLINK_FOLLOW = 1024;
var AT_EMPTY_PATH2 = 4096;
var O_WRONLY = 1;
var O_RDWR = 2;
var O_CREAT = 64;
var O_EXCL = 128;
var O_TRUNC = 512;
var O_APPEND = 1024;
var O_NONBLOCK = 2048;
var O_DSYNC = 4096;
var O_LARGEFILE2 = 32768;
var O_DIRECTORY = 65536;
var O_NOFOLLOW = 131072;
var O_CLOEXEC = 524288;
var O_SYNC = 1052672;
var O_PATH = 2097152;
var F_DUPFD_CLOEXEC = 1030;
var F_GETFD = 1;
var F_SETFD = 2;
var F_GETFL = 3;
var F_SETFL = 4;
var CLONE_VM2 = 256;
var CLONE_VFORK = 16384;
var SIGCHLD2 = 17;
var WNOHANG = 1;
var WEXITED = 4;
var WNOWAIT = 16777216;
var P_PID = 1;
var STATX_BASIC_STATS2 = 2047;
var POLLIN = 1;
var POLLOUT = 4;
var POLLERR = 8;
var POLLHUP = 16;
var POLLNVAL = 32;
var SCRATCH_BASE = 4096;
var SCRATCH_END = 1 << 20;
var SPAWN_ENTRY = 2147483632;
var ERRNO = {
  1: 63,
  2: 44,
  3: 71,
  4: 27,
  5: 29,
  6: 60,
  7: 1,
  8: 45,
  9: 8,
  10: 12,
  11: 6,
  12: 48,
  13: 2,
  14: 21,
  16: 10,
  17: 20,
  18: 75,
  19: 43,
  20: 54,
  21: 31,
  22: 28,
  23: 41,
  24: 33,
  25: 59,
  26: 74,
  27: 22,
  28: 51,
  29: 70,
  30: 69,
  31: 34,
  32: 64,
  33: 18,
  34: 68,
  35: 16,
  36: 37,
  37: 46,
  38: 52,
  39: 55,
  40: 32,
  42: 49,
  43: 24,
  67: 47,
  71: 65,
  72: 36,
  74: 9,
  75: 61,
  84: 25,
  88: 57,
  89: 17,
  90: 35,
  91: 67,
  92: 50,
  93: 66,
  95: 58,
  97: 5,
  98: 3,
  99: 4,
  100: 38,
  101: 40,
  102: 39,
  103: 13,
  104: 15,
  105: 42,
  106: 30,
  107: 53,
  110: 73,
  111: 14,
  113: 23,
  114: 7,
  115: 26,
  116: 72,
  122: 19,
  125: 11,
  130: 62,
  131: 56
};
var werr = (linux) => ERRNO[linux] ?? 29;
var FT = { unknown: 0, block: 1, char: 2, dir: 3, regular: 4, sock_dgram: 5, sock_stream: 6, symlink: 7 };
var ft_of_mode = (mode) => {
  switch (mode & 61440) {
    case 16384:
      return FT.dir;
    case 32768:
      return FT.regular;
    case 40960:
      return FT.symlink;
    case 8192:
      return FT.char;
    case 24576:
      return FT.block;
    case 49152:
      return FT.sock_stream;
    default:
      return FT.unknown;
  }
};
var ft_of_dtype = (t) => t === 4 ? FT.dir : t === 8 ? FT.regular : t === 10 ? FT.symlink : t === 2 ? FT.char : t === 6 ? FT.block : t === 12 ? FT.sock_stream : FT.unknown;
var RIGHTS_ALL = 0x1fffffffn;
var RIGHT_FD_READ = 1n << 1n;
var RIGHT_FD_WRITE = 1n << 6n;
function is_wasi_module(module) {
  return WebAssembly.Module.imports(module).some((i) => i.module === "wasi_snapshot_preview1" || i.module === "gowali");
}
var wasi_names = /* @__PURE__ */ new Set();
var gowali_names = /* @__PURE__ */ new Set();
function wasi_import_supported(module, name, kind) {
  if (kind !== "function") return false;
  if (module === "wasi_snapshot_preview1") return wasi_names.has(name);
  if (module === "gowali") return gowali_names.has(name);
  return false;
}
function wasi_process(host) {
  const { memory } = host.context;
  const kernel = host.kernel.exports;
  const K = (nr, a = 0, b = 0, c = 0, d = 0, e = 0, f = 0) => host.syscall(nr, a | 0, b | 0, c | 0, d | 0, e | 0, f | 0);
  const E = (r) => r < 0 ? werr(-r) : 0;
  let buf = null;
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
  const p = (x) => x >>> 0;
  const ld8 = (a) => (mem(p(a) + 1), u8[p(a)]);
  const ld16 = (a) => (mem(p(a) + 2), dv.getUint16(p(a), true));
  const ld32 = (a) => (mem(p(a) + 4), dv.getInt32(p(a), true));
  const ldu32 = (a) => (mem(p(a) + 4), dv.getUint32(p(a), true));
  const ld64 = (a) => (mem(p(a) + 8), dv.getBigInt64(p(a), true));
  const ldu64 = (a) => (mem(p(a) + 8), dv.getBigUint64(p(a), true));
  const st8 = (a, v) => (mem(p(a) + 1), u8[p(a)] = v);
  const st16 = (a, v) => (mem(p(a) + 2), dv.setUint16(p(a), v, true));
  const st32 = (a, v) => (mem(p(a) + 4), dv.setUint32(p(a), v >>> 0, true));
  const st64 = (a, v) => (mem(p(a) + 8), dv.setBigUint64(p(a), BigInt.asUintN(64, v), true));
  const zero = (a, n) => (mem(p(a) + n), u8.fill(0, p(a), p(a) + n));
  const copy = (to, from, n) => (mem(Math.max(p(to), p(from)) + n), u8.copyWithin(p(to), p(from), p(from) + n));
  const put = (a, b) => (mem(p(a) + b.length), u8.set(b, p(a)));
  const bytes = (a, n) => (mem(p(a) + n), u8.slice(p(a), p(a) + n));
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const lo = (x) => Number(BigInt.asUintN(32, x)) | 0;
  const hi = (x) => Number(BigInt.asIntN(32, x >> 32n));
  let top = SCRATCH_BASE;
  const salloc = (n) => {
    const a = top;
    top = top + n + 15 & ~15;
    if (top > SCRATCH_END) throw new Error("wasi: scratch space exhausted");
    return a;
  };
  const scoped = (f) => {
    const mark = top;
    try {
      return f();
    } finally {
      top = mark;
    }
  };
  const pathz = (ptr, len) => {
    const a = salloc(p(len) + 1);
    copy(a, ptr, p(len));
    st8(a + p(len), 0);
    return a;
  };
  const strz = (s) => {
    const b = enc.encode(s);
    const a = salloc(b.length + 1);
    put(a, b);
    st8(a + b.length, 0);
    return a;
  };
  let root = -1;
  const root_fd = () => {
    if (root < 0) {
      root = scoped(() => K(NR2.openat, AT_FDCWD2, strz("/"), O_PATH | O_DIRECTORY | O_CLOEXEC, 0));
    }
    return root;
  };
  let argv = null;
  let envp = [];
  const load_args = () => {
    if (argv) return;
    argv = [];
    scoped(() => {
      const size = SCRATCH_END - top - 64;
      const at = salloc(size);
      if (K(NR2.wasm_get_args, at, size) < 0) return;
      const envc = ld32(at + 4), argc = ld32(at + 8);
      const av = ldu32(at + 12), ev = ldu32(at + 16);
      const cs = (a) => {
        mem();
        let e = p(a);
        while (e < u8.length && u8[e] !== 0) e++;
        return u8.slice(p(a), e);
      };
      argv = Array.from({ length: argc }, (_, i) => cs(ldu32(av + 4 * i)));
      envp = Array.from({ length: envc }, (_, i) => cs(ldu32(ev + 4 * i)));
    });
  };
  const sizes = (list, count, size) => {
    st32(count, list.length);
    st32(size, list.reduce((n, s) => n + s.length + 1, 0));
    return 0;
  };
  const fill = (list, ptrs, data) => {
    let at = p(data);
    list.forEach((s, i) => {
      st32(ptrs + 4 * i, at);
      put(at, s);
      st8(at + s.length, 0);
      at += s.length + 1;
    });
    return 0;
  };
  const statx = (dirfd, path, flags) => {
    const sx = salloc(256);
    const r = K(NR2.statx, dirfd, path, flags, STATX_BASIC_STATS2, sx);
    return r < 0 ? { err: r } : sx;
  };
  const ts_of = (a) => BigInt(ld64(a)) * 1000000000n + BigInt(ldu32(a + 8));
  const filestat_out = (sx, out) => {
    zero(out, 64);
    const dev = BigInt(ldu32(sx + 136)) << 32n | BigInt(ldu32(sx + 140));
    st64(out, dev);
    st64(out + 8, ldu64(sx + 32));
    st8(out + 16, ft_of_mode(ld16(sx + 28)));
    st32(out + 20, 2147483648 | ld16(sx + 28) & 4095);
    st64(out + 24, BigInt(ldu32(sx + 16)));
    st64(out + 32, ldu64(sx + 40));
    st64(out + 40, ts_of(sx + 64));
    st64(out + 48, ts_of(sx + 112));
    st64(out + 56, ts_of(sx + 96));
  };
  const fd_stat = (fd, out) => scoped(() => {
    const r = statx(fd, strz(""), AT_EMPTY_PATH2);
    if (typeof r !== "number") return E(r.err);
    filestat_out(r, out);
    return 0;
  });
  const UTIME_NOW = (1 << 30) - 1, UTIME_OMIT = (1 << 30) - 2;
  const times = (atim, mtim, flags) => {
    const ts = salloc(32);
    const set = (at, t, given, now) => {
      if (flags & now) {
        st64(at, 0n);
        st64(at + 8, BigInt(UTIME_NOW));
      } else if (flags & given) {
        st64(at, t / 1000000000n);
        st64(at + 8, t % 1000000000n);
      } else {
        st64(at, 0n);
        st64(at + 8, BigInt(UTIME_OMIT));
      }
    };
    set(ts, atim, 1, 2);
    set(ts + 16, mtim, 4, 8);
    return ts;
  };
  const listings = /* @__PURE__ */ new Map();
  const read_dir = (fd) => scoped(() => {
    const r0 = K(NR2.llseek, fd, 0, 0, salloc(8), 0);
    if (r0 < 0) return r0;
    const out = [];
    const size = 32768;
    const b = salloc(size);
    for (; ; ) {
      const n = K(NR2.getdents64, fd, b, size);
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
  const poll_oneoff = (inp, out, nsubs, nevents) => scoped(() => {
    const n = p(nsubs);
    if (n === 0) return 28;
    const subs = [];
    let timeout = null;
    const now = (clock) => scoped(() => {
      const ts2 = salloc(16);
      K(NR2.clock_gettime64, clock, ts2);
      return ts_of(ts2);
    });
    for (let i = 0; i < n; i++) {
      const s = inp + 48 * i;
      const tag = ld8(s + 8);
      const sub = { ud: ldu64(s), tag, fd: ld32(s + 16), deadline: 0n, clock: 0 };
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
    const r = K(NR2.ppoll_time64, pfds, fdsubs.length, ts, 0, 8);
    if (r < 0) return E(r);
    let k = 0;
    const ev = (ud, err, type, flags = 0) => {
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
    });
    if (r === 0 || k === 0) {
      for (const s of subs) if (s.tag === 0 && s.deadline === timeout) ev(s.ud, 0, 0);
    }
    st32(nevents, k);
    return 0;
  });
  const spawn_child = (d) => {
    const fail = (r2) => {
      st32(d + 32, -r2);
      K(NR2.exit, 127);
    };
    const nfds = ldu32(d + 16), fdp = ldu32(d + 20), flags = ldu32(d + 24);
    const fds = Array.from({ length: nfds }, (_, i) => ld32(fdp + 4 * i));
    for (let i = 0; i < nfds; i++) {
      const f = fds[i];
      if (f >= 0 && f < i) {
        const r2 = K(NR2.fcntl64, f, F_DUPFD_CLOEXEC, nfds);
        if (r2 < 0) return fail(r2);
        fds[i] = r2;
      }
    }
    for (let i = 0; i < nfds; i++) {
      const f = fds[i];
      if (f < 0) K(NR2.close, i);
      else if (f === i) {
        const r2 = K(NR2.fcntl64, i, F_SETFD, 0);
        if (r2 < 0) return fail(r2);
      } else {
        const r2 = K(NR2.dup3, f, i, 0);
        if (r2 < 0) return fail(r2);
      }
    }
    if (flags & 1) {
      const r2 = K(NR2.setsid);
      if (r2 < 0) return fail(r2);
    }
    if (flags & 2) {
      const r2 = K(NR2.setpgid, 0, ld32(d + 28));
      if (r2 < 0) return fail(r2);
    }
    const dir = ldu32(d + 12);
    if (dir) {
      const r2 = K(NR2.chdir, dir);
      if (r2 < 0) return fail(r2);
    }
    const r = K(NR2.execve, ldu32(d), ldu32(d + 4), ldu32(d + 8));
    fail(r);
  };
  const wasi = {
    args_sizes_get: (count, size) => (load_args(), sizes(argv, count, size)),
    args_get: (ptrs, data) => (load_args(), fill(argv, ptrs, data)),
    environ_sizes_get: (count, size) => (load_args(), sizes(envp, count, size)),
    environ_get: (ptrs, data) => (load_args(), fill(envp, ptrs, data)),
    clock_res_get: (_id, out) => (st64(out, 1000n), 0),
    clock_time_get: (id, _precision, out) => scoped(() => {
      const ts = salloc(16);
      const r = K(NR2.clock_gettime64, id, ts);
      if (r < 0) return E(r);
      st64(out, ts_of(ts));
      return 0;
    }),
    fd_advise: () => 0,
    fd_allocate: () => 58,
    fd_close: (fd) => {
      listings.delete(fd);
      if (fd === root) return 8;
      return E(K(NR2.close, fd));
    },
    fd_datasync: (fd) => E(K(NR2.fdatasync, fd)),
    fd_sync: (fd) => E(K(NR2.fsync, fd)),
    fd_fdstat_get: (fd, out) => scoped(() => {
      const r = statx(fd, strz(""), AT_EMPTY_PATH2);
      if (typeof r !== "number") return E(r.err);
      const fl = K(NR2.fcntl64, fd, F_GETFL, 0);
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
      const fl = K(NR2.fcntl64, fd, F_GETFL, 0);
      if (fl < 0) return E(fl);
      let nf = fl & ~(O_APPEND | O_NONBLOCK);
      if (flags & 1) nf |= O_APPEND;
      if (flags & 4) nf |= O_NONBLOCK;
      return E(K(NR2.fcntl64, fd, F_SETFL, nf));
    },
    fd_fdstat_set_rights: () => 0,
    fd_filestat_get: (fd, out) => fd_stat(fd, out),
    fd_filestat_set_size: (fd, size) => E(K(NR2.ftruncate64, fd, lo(size), hi(size))),
    fd_filestat_set_times: (fd, atim, mtim, flags) => scoped(() => E(K(NR2.utimensat_time64, fd, 0, times(atim, mtim, flags), 0))),
    fd_pread: (fd, iovs, n, off, nread) => {
      let total = 0;
      for (let i = 0; i < p(n); i++) {
        const b = ldu32(iovs + 8 * i), len = ldu32(iovs + 8 * i + 4);
        if (!len) continue;
        const o = off + BigInt(total);
        const r = K(NR2.pread64, fd, b, len, lo(o), hi(o));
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
    fd_pwrite: (fd, iovs, n, off, nwritten) => {
      let total = 0;
      for (let i = 0; i < p(n); i++) {
        const b = ldu32(iovs + 8 * i), len = ldu32(iovs + 8 * i + 4);
        if (!len) continue;
        const o = off + BigInt(total);
        const r = K(NR2.pwrite64, fd, b, len, lo(o), hi(o));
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
      return K(NR2.fcntl64, fd, F_GETFD, 0) < 0 ? 8 : 54;
    },
    fd_prestat_dir_name: (fd, out, len) => {
      if (fd !== root) return 8;
      if (p(len) < 1) return 37;
      st8(out, 47);
      return 0;
    },
    fd_read: (fd, iovs, n, nread) => {
      const r = K(NR2.readv, fd, iovs, n);
      if (r < 0) return E(r);
      st32(nread, r);
      return 0;
    },
    fd_write: (fd, iovs, n, nwritten) => {
      const r = K(NR2.writev, fd, iovs, n);
      if (r < 0) return E(r);
      st32(nwritten, r);
      return 0;
    },
    fd_readdir: (fd, out, len, cookie, used) => {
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
        const e = list[i];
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
      const r = K(NR2.dup3, from, to, O_CLOEXEC);
      if (r < 0) return E(r);
      K(NR2.close, from);
      return 0;
    },
    fd_seek: (fd, off, whence, out) => scoped(() => {
      const res = salloc(8);
      const r = K(NR2.llseek, fd, hi(off), lo(off), res, whence);
      if (r < 0) return E(r);
      st64(out, ldu64(res));
      return 0;
    }),
    fd_tell: (fd, out) => wasi.fd_seek(fd, 0n, 1, out),
    path_create_directory: (fd, path, len) => scoped(() => E(K(NR2.mkdirat, fd, pathz(path, len), 511))),
    path_filestat_get: (fd, flags, path, len, out) => scoped(() => {
      const r = statx(fd, pathz(path, len), flags & 1 ? 0 : AT_SYMLINK_NOFOLLOW2);
      if (typeof r !== "number") return E(r.err);
      filestat_out(r, out);
      return 0;
    }),
    path_filestat_set_times: (fd, flags, path, len, atim, mtim, fst) => scoped(() => E(K(NR2.utimensat_time64, fd, pathz(path, len), times(atim, mtim, fst), flags & 1 ? 0 : AT_SYMLINK_NOFOLLOW2))),
    path_link: (ofd, oflags, op, ol, nfd, np, nl) => scoped(() => E(K(NR2.linkat, ofd, pathz(op, ol), nfd, pathz(np, nl), oflags & 1 ? AT_SYMLINK_FOLLOW : 0))),
    path_open: (fd, dirflags, path, len, oflags, base, _inh, fdflags, out) => open(fd, dirflags, path, len, oflags, base, fdflags, 438, out),
    path_readlink: (fd, path, len, out, size, used) => scoped(() => {
      const r = K(NR2.readlinkat, fd, pathz(path, len), out, size);
      if (r < 0) return E(r);
      st32(used, r);
      return 0;
    }),
    path_remove_directory: (fd, path, len) => scoped(() => E(K(NR2.unlinkat, fd, pathz(path, len), AT_REMOVEDIR2))),
    path_rename: (ofd, op, ol, nfd, np, nl) => scoped(() => E(K(NR2.renameat2, ofd, pathz(op, ol), nfd, pathz(np, nl), 0))),
    path_symlink: (op, ol, fd, np, nl) => scoped(() => E(K(NR2.symlinkat, pathz(op, ol), fd, pathz(np, nl)))),
    path_unlink_file: (fd, path, len) => scoped(() => E(K(NR2.unlinkat, fd, pathz(path, len), 0))),
    poll_oneoff,
    proc_exit: (code) => {
      K(NR2.exit_group, code);
    },
    proc_raise: (sig) => E(K(NR2.kill, K(NR2.getpid), sig >= 16 ? sig + 1 : sig)),
    random_get: (b, n) => {
      let done = 0;
      while (done < p(n)) {
        const r = K(NR2.getrandom, p(b) + done, p(n) - done, 0);
        if (r < 0) return E(r);
        done += r;
      }
      return 0;
    },
    sched_yield: () => E(K(NR2.sched_yield)),
    sock_accept: (fd, flags, out) => {
      const r = K(NR2.accept4, fd, 0, 0, O_CLOEXEC | (flags & 4 ? O_NONBLOCK : 0));
      if (r < 0) return E(r);
      st32(out, r);
      return 0;
    },
    sock_recv: () => 52,
    sock_send: () => 52,
    sock_shutdown: (fd, how) => E(K(NR2.shutdown, fd, how === 1 ? 0 : how === 2 ? 1 : 2))
  };
  function open(fd, dirflags, path, len, oflags, base, fdflags, mode, out) {
    return scoped(() => {
      let flags = O_CLOEXEC | O_LARGEFILE2;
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
      const res = K(NR2.openat, fd, pathz(path, len), flags, mode);
      if (res < 0) return E(res);
      st32(out, res);
      return 0;
    });
  }
  const neg = (r) => r < 0 ? -werr(-r) : r;
  const gowali = {
    spawn: (d) => {
      st32(d + 32, 0);
      const pid = K(NR2.clone, SPAWN_ENTRY, d, CLONE_VM2 | CLONE_VFORK | SIGCHLD2, 0, 0, 0);
      if (pid < 0) return neg(pid);
      const err = ldu32(d + 32);
      if (err) {
        scoped(() => K(NR2.wait4, pid, salloc(4), 0, 0));
        return -werr(err);
      }
      return pid;
    },
    wait4: (pid, status, options) => {
      if (options & WNOWAIT) {
        return scoped(() => {
          const info = salloc(128);
          zero(info, 128);
          const r = K(NR2.waitid, P_PID, pid, info, WEXITED | WNOWAIT | options & WNOHANG, 0);
          if (r < 0) return neg(r);
          return ld32(info + 12);
        });
      }
      return neg(K(NR2.wait4, pid, status, options, 0));
    },
    kill: (pid, sig) => E(K(NR2.kill, pid, sig >= 16 ? sig + 1 : sig)),
    pipe: (fds) => E(K(NR2.pipe2, fds, O_CLOEXEC)),
    getpid: () => K(NR2.getpid),
    getppid: () => K(NR2.getppid),
    path_open: (fd, dirflags, path, len, oflags, base, _inh, fdflags, mode, out) => open(fd, dirflags, path, len, oflags, base, fdflags, mode & 4095, out),
    chmod: (fd, path, len, mode) => scoped(() => E(K(NR2.fchmodat, fd, pathz(path, len), mode))),
    fchmod: (fd, mode) => E(K(NR2.fchmod, fd, mode)),
    access: (fd, path, len, mode) => scoped(() => E(K(NR2.faccessat, fd, pathz(path, len), mode))),
    umask: (m) => K(NR2.umask, m),
    flock: (fd, how) => E(K(NR2.flock, fd, how)),
    dup: (fd) => neg(K(NR2.fcntl64, fd, F_DUPFD_CLOEXEC, 0)),
    dup2: (fd, nfd) => fd === nfd ? E(Math.min(0, K(NR2.fcntl64, fd, F_GETFD, 0))) : E(K(NR2.dup3, fd, nfd, O_CLOEXEC))
  };
  return {
    imports: { wasi_snapshot_preview1: wasi, gowali },
    entry(fn, arg) {
      if (fn !== SPAWN_ENTRY) return void 0;
      return () => spawn_child(arg);
    }
  };
}
for (const n of [
  "args_sizes_get",
  "args_get",
  "environ_sizes_get",
  "environ_get",
  "clock_res_get",
  "clock_time_get",
  "fd_advise",
  "fd_allocate",
  "fd_close",
  "fd_datasync",
  "fd_sync",
  "fd_fdstat_get",
  "fd_fdstat_set_flags",
  "fd_fdstat_set_rights",
  "fd_filestat_get",
  "fd_filestat_set_size",
  "fd_filestat_set_times",
  "fd_pread",
  "fd_pwrite",
  "fd_prestat_get",
  "fd_prestat_dir_name",
  "fd_read",
  "fd_write",
  "fd_readdir",
  "fd_renumber",
  "fd_seek",
  "fd_tell",
  "path_create_directory",
  "path_filestat_get",
  "path_filestat_set_times",
  "path_link",
  "path_open",
  "path_readlink",
  "path_remove_directory",
  "path_rename",
  "path_symlink",
  "path_unlink_file",
  "poll_oneoff",
  "proc_exit",
  "proc_raise",
  "random_get",
  "sched_yield",
  "sock_accept",
  "sock_recv",
  "sock_send",
  "sock_shutdown"
]) wasi_names.add(n);
for (const n of ["spawn", "wait4", "kill", "pipe", "getpid", "getppid", "path_open", "chmod", "fchmod", "access", "umask", "dup", "dup2", "flock"])
  gowali_names.add(n);

// src/extension.ts
function extra_user_import_supported(module, name, kind) {
  return wali_import_supported(module, name, kind) || wasi_import_supported(module, name, kind) || lowland_args_import_supported(module, name, kind);
}
function user_extension(host) {
  if (is_wali_module(host.context.module)) return wali_process(host);
  if (is_wasi_module(host.context.module)) return wasi_process(host);
  return { imports: { linux: lowland_args_imports(host) } };
}

// tombl/kernel/src/wasm.ts
var supported_user_module_imports = /* @__PURE__ */ new Set([
  "env\0memory\0memory",
  "linux\0syscall\0function",
  "linux\0get_thread_area\0function",
  "linux\0copy_siginfo\0function"
]);
function user_module_imports_supported(module) {
  return WebAssembly.Module.imports(module).every(
    ({ module: module2, name, kind }) => supported_user_module_imports.has(`${module2}\0${name}\0${kind}`) || extra_user_import_supported(module2, name, kind)
  );
}
function allocate_shared_memory(initial_pages, preferred_maximum_pages, allocate = (descriptor) => new WebAssembly.Memory(descriptor)) {
  let maximum_pages = preferred_maximum_pages;
  for (; ; ) {
    try {
      return {
        memory: allocate({
          initial: initial_pages,
          maximum: maximum_pages,
          shared: true
        }),
        maximum_pages
      };
    } catch (error) {
      const smaller_maximum = Math.max(initial_pages, Math.floor(maximum_pages / 2));
      if (!(error instanceof RangeError) || smaller_maximum >= maximum_pages) {
        throw error;
      }
      maximum_pages = smaller_maximum;
    }
  }
}
function memory_bytes(memory, address, length) {
  try {
    let buffer = memory.buffer;
    if (length !== void 0 && address + length > buffer.byteLength) {
      memory.grow(0);
      buffer = memory.buffer;
    }
    const view_length = length ?? buffer.byteLength - address;
    if (!Number.isSafeInteger(address) || !Number.isSafeInteger(view_length) || address < 0 || view_length < 0 || view_length > buffer.byteLength || address > buffer.byteLength - view_length) {
      return null;
    }
    return new Uint8Array(buffer, address, view_length);
  } catch {
    return null;
  }
}
var WASM_USER_MEMORY_NONE = 0;
var WASM_USER_MEMORY_SHARE = 1;
var WASM_USER_MEMORY_COPY = 2;
var HALT_KERNEL = Symbol("halt kernel");
function kernel_imports({
  is_worker,
  memory,
  spawn_worker,
  boot_console_write,
  boot_console_close,
  terminate_machine,
  run_on_main,
  get_user_context,
  worker_exit
}) {
  return {
    breakpoint: () => {
      debugger;
    },
    halt_worker: () => {
      if (!is_worker) throw new Error("Halt called in main thread");
      worker_exit();
      platform.quit();
      throw HALT_KERNEL;
    },
    terminate_machine: (reason) => {
      if (!is_worker) {
        throw new Error("Machine termination called in main thread");
      }
      terminate_machine(reason);
      throw HALT_KERNEL;
    },
    boot_console_write: (msg, len) => {
      const address = msg >>> 0;
      const length = len >>> 0;
      boot_console_write(new Uint8Array(memory.buffer, address, length).slice().buffer);
    },
    boot_console_close,
    return_address: (_level) => {
      return 0;
    },
    get_now_nsec: () => {
      return BigInt(Math.round((performance.now() + performance.timeOrigin) * 200)) * 5000n;
    },
    get_stacktrace: (buf, size) => {
      const address = buf >>> 0;
      const capacity = size >>> 0;
      const trace = new TextEncoder().encode(new Error().stack?.split("\n").slice(5).join("\n"));
      if (trace.byteLength > capacity && capacity >= 3) {
        trace[capacity - 1] = 46;
        trace[capacity - 2] = 46;
        trace[capacity - 3] = 46;
      }
      new Uint8Array(memory.buffer).set(trace.subarray(0, capacity), address);
    },
    spawn_worker: (fn, arg, comm, comm_len, user_memory) => {
      const comm_address = comm >>> 0;
      const comm_length = comm_len >>> 0;
      const name = new TextDecoder().decode(
        new Uint8Array(memory.buffer, comm_address, comm_length).slice()
        // copy to transfer to non-shared backing
      );
      let user = null;
      let copy_user_memory = false;
      if (user_memory !== WASM_USER_MEMORY_NONE) {
        const context = get_user_context();
        if (!context) return -22;
        switch (user_memory) {
          case WASM_USER_MEMORY_SHARE:
            user = context;
            break;
          case WASM_USER_MEMORY_COPY:
            user = context;
            copy_user_memory = true;
            break;
          default:
            return -22;
        }
      }
      return spawn_worker(fn, arg, name, user, copy_user_memory);
    },
    run_on_main
  };
}

// tombl/kernel/src/worker.ts
var unavailable = () => {
  throw new Error("not available on worker thread");
};
var endpoint = platform.worker_endpoint();
var postMessage = (message, transfer) => post_endpoint(endpoint, message, transfer);
function user_imports({
  kernel_memory,
  get_kernel_instance,
  parent_user: parent
}) {
  const HALT_USER = Symbol("halt user");
  let context = parent;
  let instance = null;
  let extension = null;
  let pending_module_bytes = null;
  let pending = null;
  const siginfo_copy_results = [];
  function copy_bytes(destination_memory, destination, source_memory, source, length) {
    const to = memory_bytes(destination_memory, destination, length);
    const from = memory_bytes(source_memory, source, length);
    if (!to || !from) return length;
    try {
      to.set(from);
      return 0;
    } catch {
      return length;
    }
  }
  function user_atomic_word(uaddr) {
    const address = uaddr >>> 0;
    if (!context || (address & 3) !== 0) return null;
    const bytes = memory_bytes(context.memory, address, Int32Array.BYTES_PER_ELEMENT);
    return bytes ? new Int32Array(bytes.buffer, bytes.byteOffset, 1) : null;
  }
  function write_kernel_u32(addr, value) {
    const bytes = memory_bytes(kernel_memory, addr >>> 0, Uint32Array.BYTES_PER_ELEMENT);
    if (!bytes) return false;
    new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).setUint32(0, value, true);
    return true;
  }
  function call_start() {
    const instance2 = get_instance();
    assert(instance2);
    const { _start } = instance2.exports;
    assert(typeof _start === "function", "_start not found");
    _start();
    throw new Error("_start reached the end without exiting");
  }
  let call_entry = call_start;
  function create_instance(context2) {
    const kernel_instance = get_kernel_instance();
    const syscall = (nr, arg0, arg1, arg2, arg3, arg4, arg5) => {
      const original_instance = instance;
      const ret = kernel_instance.exports.syscall(nr, arg0, arg1, arg2, arg3, arg4, arg5);
      if (instance !== original_instance) {
        call_entry = call_start;
        throw HALT_USER;
      }
      return ret;
    };
    extension = user_extension({ context: context2, kernel: kernel_instance, syscall, instance: () => get_instance() });
    make_instance = () => new WebAssembly.Instance(context2.module, {
      ...extension.imports,
      env: { memory: context2.memory },
      linux: {
        ...extension.imports.linux,
        syscall,
        get_thread_area: kernel_instance.exports.get_thread_area,
        copy_siginfo: (to) => {
          const result = kernel_instance.exports.copy_siginfo(to);
          const current = siginfo_copy_results.length - 1;
          if (current >= 0) siginfo_copy_results[current] = result;
          return result;
        }
      }
    });
  }
  let make_instance = null;
  function get_instance() {
    if (!instance && make_instance) {
      instance = make_instance();
      make_instance = null;
    }
    return instance;
  }
  function instantiate(fresh_memory) {
    if (fresh_memory) {
      assert(pending);
      context = pending;
      pending = null;
    }
    assert(context);
    instance = null;
    create_instance(context);
    if (fresh_memory) get_instance();
  }
  return {
    get context() {
      return context;
    },
    prepare() {
      if (parent) instantiate(false);
    },
    imports: {
      // program management:
      compile_begin(size) {
        pending_module_bytes = null;
        pending = null;
        try {
          pending_module_bytes = new Uint8Array(size >>> 0);
          return 0;
        } catch {
          return -12;
        }
      },
      compile_write(buf, offset, size) {
        const source = buf >>> 0;
        const destination = offset >>> 0;
        const length = size >>> 0;
        const kernel_buffer = kernel_memory.buffer;
        if (!pending_module_bytes || source > kernel_buffer.byteLength - length || destination > pending_module_bytes.length - length) {
          return -22;
        }
        pending_module_bytes.set(new Uint8Array(kernel_buffer, source, length), destination);
        return 0;
      },
      compile_end(maximum_memory_pages) {
        const bytes = pending_module_bytes;
        pending_module_bytes = null;
        if (!bytes) return -22;
        const rlimit_pages = maximum_memory_pages >>> 0;
        let module;
        let minimum;
        let maximum;
        try {
          const memories = read_wasm_memories(bytes);
          const memory_import = memories.imports[0];
          if (memories.definitions.length !== 0 || memories.imports.length !== 1 || !memory_import || memory_import.module !== "env" || memory_import.name !== "memory" || memory_import.type.address !== "i32" || !memory_import.type.shared || memory_import.type.maximum === void 0) {
            return -8;
          }
          module = new WebAssembly.Module(bytes);
          if (!user_module_imports_supported(module)) {
            return -8;
          }
          minimum = Number(memory_import.type.minimum);
          maximum = Math.min(Number(memory_import.type.maximum), rlimit_pages);
        } catch {
          return -8;
        }
        if (maximum < minimum) return -12;
        let allocated;
        try {
          allocated = allocate_shared_memory(minimum, maximum);
        } catch {
          return -12;
        }
        const next_context = { module, ...allocated };
        pending = next_context;
        return 0;
      },
      compile_abort() {
        pending_module_bytes = null;
        pending = null;
      },
      instantiate(fresh_memory) {
        instantiate(Boolean(fresh_memory));
      },
      call() {
        for (; ; ) {
          try {
            call_entry();
          } catch (error) {
            if (error === HALT_USER) continue;
            if (error === HALT_KERNEL) throw error;
            console.error("error running user module:", error);
            return;
          }
        }
      },
      switch_entry(fn, arg) {
        assert(parent);
        const entry = extension?.entry?.(fn, arg);
        if (entry) {
          call_entry = entry;
          return;
        }
        call_entry = () => {
          const instance2 = get_instance();
          assert(instance2);
          const { __indirect_function_table } = instance2.exports;
          assert(__indirect_function_table instanceof WebAssembly.Table, "Invalid function table");
          const f = __indirect_function_table.get(fn >>> 0);
          assert(typeof f === "function" && f.length === 1, "Invalid function signature");
          f(arg);
          console.warn("thread entrypoint reached the end without exiting");
        };
      },
      // signal handling:
      call_signal_handler(fn, sig) {
        const instance2 = get_instance();
        assert(instance2);
        const { __indirect_function_table } = instance2.exports;
        assert(__indirect_function_table instanceof WebAssembly.Table, "Invalid function table");
        const f = __indirect_function_table.get(fn >>> 0);
        assert(typeof f === "function" && f.length === 1, "Invalid function signature");
        f(sig);
      },
      call_siginfo_handler(trampoline, fn, sig) {
        const instance2 = get_instance();
        assert(instance2);
        if (extension?.siginfo_handler) {
          try {
            return extension.siginfo_handler(fn, sig);
          } finally {
            get_kernel_instance().exports.clear_siginfo();
          }
        }
        const { __indirect_function_table } = instance2.exports;
        assert(__indirect_function_table instanceof WebAssembly.Table, "Invalid function table");
        const f = __indirect_function_table.get(trampoline >>> 0);
        assert(typeof f === "function" && f.length === 2, "Invalid siginfo trampoline");
        siginfo_copy_results.push(null);
        try {
          f(fn, sig);
          return siginfo_copy_results.at(-1) ?? -22;
        } finally {
          try {
            get_kernel_instance().exports.clear_siginfo();
          } finally {
            siginfo_copy_results.pop();
          }
        }
      },
      // memory:
      read(to, from, n) {
        const length = n >>> 0;
        if (!context) return length;
        return copy_bytes(kernel_memory, to >>> 0, context.memory, from >>> 0, length);
      },
      write(to, from, n) {
        const length = n >>> 0;
        if (!context) return length;
        return copy_bytes(context.memory, to >>> 0, kernel_memory, from >>> 0, length);
      },
      write_zeroes(to, n) {
        const length = n >>> 0;
        if (!context) return length;
        const destination = memory_bytes(context.memory, to >>> 0, length);
        if (!destination) return length;
        try {
          destination.fill(0);
          return 0;
        } catch {
          return length;
        }
      },
      futex_atomic_op(oldval, uaddr, op, oparg) {
        const word = user_atomic_word(uaddr);
        if (!word) return -14;
        let old;
        switch (op) {
          case 0:
            old = Atomics.exchange(word, 0, oparg);
            break;
          case 1:
            old = Atomics.add(word, 0, oparg);
            break;
          case 2:
            old = Atomics.or(word, 0, oparg);
            break;
          case 3:
            old = Atomics.and(word, 0, ~oparg);
            break;
          case 4:
            old = Atomics.xor(word, 0, oparg);
            break;
          default:
            return -38;
        }
        return write_kernel_u32(oldval, old) ? 0 : -14;
      },
      futex_atomic_cmpxchg(oldval, uaddr, expected, replacement) {
        const word = user_atomic_word(uaddr);
        if (!word) return -14;
        const old = Atomics.compareExchange(word, 0, expected, replacement);
        return write_kernel_u32(oldval, old) ? 0 : -14;
      }
    }
  };
}
function start({
  fn,
  arg,
  vmlinux,
  memory,
  user: initial_user_context,
  user_copy_status
}) {
  memory.grow(0);
  initial_user_context?.memory.grow(0);
  let user_context = initial_user_context;
  if (user_copy_status) {
    assert(user_context);
    try {
      const source = memory_bytes(user_context.memory, 0);
      if (!source) throw new RangeError("invalid source memory");
      const copied = allocate_shared_memory(
        source.byteLength / 65536,
        user_context.maximum_pages
      );
      const destination = memory_bytes(copied.memory, 0, source.byteLength);
      if (!destination) throw new RangeError("invalid destination memory");
      destination.set(source);
      user_context = { module: user_context.module, ...copied };
      Atomics.store(user_copy_status, 0, 1);
    } catch {
      Atomics.store(user_copy_status, 0, -12);
    }
    Atomics.notify(user_copy_status, 0);
    if (Atomics.load(user_copy_status, 0) < 0) {
      postMessage({ type: "worker_exit" });
      platform.quit();
      return;
    }
  }
  const user = user_imports({
    kernel_memory: memory,
    get_kernel_instance: () => instance,
    parent_user: user_context
  });
  const imports = {
    env: { memory },
    boot: {
      get_devicetree: unavailable,
      get_initramfs: unavailable
    },
    user: user.imports,
    kernel: kernel_imports({
      is_worker: true,
      memory,
      spawn_worker(fn2, arg2, name, user2, copy_user_memory) {
        const direct = new MessageChannel();
        postMessage(
          {
            type: "spawn_worker",
            name,
            port: direct.port1
          },
          [direct.port1]
        );
        const user_copy_status2 = copy_user_memory ? new Int32Array(new SharedArrayBuffer(4)) : null;
        direct.port2.postMessage({
          type: "init",
          fn: fn2,
          arg: arg2,
          vmlinux,
          memory,
          user: user2,
          user_copy_status: user_copy_status2
        });
        if (!user_copy_status2) return 0;
        Atomics.wait(user_copy_status2, 0, 0);
        const result = Atomics.load(user_copy_status2, 0);
        assert(result === 1 || result < 0, "copy wait completed without a result");
        return result === 1 ? 0 : result;
      },
      boot_console_write(message) {
        postMessage({ type: "boot_console_write", message });
      },
      boot_console_close() {
        postMessage({ type: "boot_console_close" });
      },
      terminate_machine(reason) {
        postMessage({ type: "terminate_machine", reason });
      },
      run_on_main(fn2, arg2) {
        postMessage({ type: "run_on_main", fn: fn2, arg: arg2 });
      },
      get_user_context() {
        return user.context;
      },
      worker_exit() {
        postMessage({ type: "worker_exit" });
      }
    }),
    virtio: {
      set_features: unavailable,
      setup: unavailable,
      reset: unavailable,
      enable_vring: unavailable,
      disable_vring: unavailable,
      notify: unavailable
    }
  };
  const instance = new WebAssembly.Instance(vmlinux, imports);
  user.prepare();
  try {
    instance.exports.__indirect_function_table.get(fn >>> 0)(arg);
  } catch (error) {
    if (error === HALT_KERNEL) return;
    throw error;
  }
}
listen_endpoint(endpoint, {
  message(raw) {
    const message = raw;
    if (message.type === "forwarded_init") {
      message.port.onmessage = ({ data }) => {
        message.port.close();
        start(data);
      };
      message.port.start();
      return;
    }
    start(message);
  }
});
