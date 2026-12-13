// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// The address space of a WALI process: one shared wasm memory, which the
// guest kernel does not manage (it has no mmap for wasm user programs). The
// bridge hands out 4 KiB pages itself and grows the memory when it runs out.
//
// The allocator's state lives in the process's own memory, right after
// __heap_base, so that every thread of the process (each its own worker, its
// own instance, sharing the memory) sees the same state, and a fresh memory
// after execve starts from nothing:
//
//   base + 0   magic
//   base + 4   lock (0 free, 1 held, 2 held with waiters)
//   base + 8   pages accounted for (the memory's size when last looked at)
//   base + 12  lowest page that may be free
//   base + 4096 .. + 135168  bitmap, one bit per 4 KiB page of 4 GiB

export const PAGE = 4096;
const WASM_PAGE = 65536;
const MAGIC = 0x494c4157; // "WALI"
const BITMAP_OFFSET = PAGE;
const BITMAP_BYTES = (0x100000000 / PAGE) / 8; // 128 KiB
const STATE_BYTES = BITMAP_OFFSET + BITMAP_BYTES;

export class AddressSpace {
  readonly base: number;
  private buffer: ArrayBufferLike | null = null;
  private i32!: Int32Array;
  private bitmap!: Int32Array;
  private u8!: Uint8Array;

  constructor(
    readonly memory: WebAssembly.Memory,
    heap_base: number,
  ) {
    this.base = align_up(heap_base >>> 0, PAGE);
  }

  /** Fresh views of the memory, after a refresh if `end` lies past them. */
  view(end = 0): Uint8Array {
    let b = this.memory.buffer;
    if (end > b.byteLength) {
      this.memory.grow(0); // another agent may have grown it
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

  private size_pages(): number {
    return Math.floor(this.view().byteLength / PAGE);
  }

  /** Sets the state up once per memory; threads and later calls find it. */
  init(): void {
    const need = this.base + STATE_BYTES;
    if (this.memory.buffer.byteLength < need) {
      this.memory.grow(Math.ceil((need - this.memory.buffer.byteLength) / WASM_PAGE));
    }
    this.view(need);
    const s = this.i32;
    if (Atomics.load(s, 0) === MAGIC) return;
    // Only the first thread of a process gets here, before it can clone.
    this.bitmap.fill(0);
    const used = need / PAGE;
    this.mark(0, used, true);
    s[2] = this.size_pages();
    s[3] = used;
    Atomics.store(s, 0, MAGIC);
  }

  private lock(): void {
    const s = this.i32;
    let c = Atomics.compareExchange(s, 1, 0, 1);
    if (c === 0) return;
    for (;;) {
      if (c === 2 || Atomics.compareExchange(s, 1, 1, 2) !== 0) Atomics.wait(s, 1, 2);
      c = Atomics.compareExchange(s, 1, 0, 2);
      if (c === 0) return;
    }
  }

  private unlock(): void {
    if (Atomics.exchange(this.i32, 1, 0) === 2) Atomics.notify(this.i32, 1, 1);
  }

  private mark(first: number, count: number, used: boolean): void {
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

  private is_free(first: number, count: number): boolean {
    const m = this.bitmap;
    for (let p = first; p < first + count; p++) if (m[p >>> 5] & (1 << (p & 31))) return false;
    return true;
  }

  /** Accounts for growth by other code (a module's own memory.grow): that memory is in use. */
  private catch_up(): void {
    const s = this.i32;
    const size = this.size_pages();
    if (size > s[2]) {
      this.mark(s[2], size - s[2], true);
      s[2] = size;
    }
  }

  /** Grows the memory so that `pages` 4 KiB pages exist. Returns false when it cannot. */
  private grow_to(pages: number): boolean {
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
  alloc(count: number, out: { dirty: boolean }): number {
    this.lock();
    try {
      this.view();
      this.catch_up();
      const s = this.i32;
      const top = s[2];
      const m = this.bitmap;
      let run = 0;
      let start = 0;
      let p = s[3];
      while (p < top) {
        const w = m[p >>> 5]!;
        if ((p & 31) === 0) {
          if (w === -1) {
            run = 0;
            p += 32;
            continue;
          }
          if (w === 0 && p + 32 <= top) {
            if (run === 0) start = p;
            run += 32;
            p += 32;
            if (run >= count) break;
            continue;
          }
        }
        if (w & (1 << (p & 31))) run = 0;
        else {
          if (run === 0) start = p;
          if (++run >= count) break;
        }
        p++;
      }
      if (run < count) {
        // Extend the free run at the end of the memory (if any) by growing it.
        if (run === 0 || start + run !== top) start = top;
        if (!this.grow_to(start + count)) return 0;
      }
      out.dirty = start < top;
      this.mark(start, count, true);
      if (start === s[3]) s[3] = start + count;
      return start * PAGE;
    } finally {
      this.unlock();
    }
  }

  /** Claims a fixed range (MAP_FIXED), growing the memory as needed. */
  claim(addr: number, count: number, replace: boolean): boolean {
    this.lock();
    try {
      this.view();
      this.catch_up();
      const first = addr / PAGE;
      if (!replace && !this.is_free(first, Math.min(count, Math.max(0, this.i32[2]! - first)))) return false;
      if (!this.grow_to(first + count)) return false;
      this.view();
      this.mark(first, count, true);
      return true;
    } finally {
      this.unlock();
    }
  }

  /** Tries to extend an allocation in place. */
  extend(addr: number, old_count: number, new_count: number): boolean {
    this.lock();
    try {
      this.view();
      this.catch_up();
      const first = addr / PAGE + old_count;
      const extra = new_count - old_count;
      const top = this.i32[2]!;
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

  free(addr: number, count: number): void {
    const first = addr / PAGE;
    if (first < (this.base + STATE_BYTES) / PAGE) return; // never the image or this state
    this.lock();
    try {
      this.view();
      const top = this.i32[2]!;
      const n = Math.min(count, top - first);
      if (n <= 0) return;
      this.mark(first, n, false);
      if (first < this.i32[3]!) this.i32[3] = first;
    } finally {
      this.unlock();
    }
  }
}

export function align_up(x: number, a: number): number {
  return Math.ceil(x / a) * a;
}
