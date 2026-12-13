// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// A Wisp v1 client: many TCP streams over one WebSocket. Written from the
// protocol description (github.com/MercuryWorkshop/wisp-protocol), no code
// taken from any implementation.
//
// Packet: type u8, stream id u32 LE, payload.
//   CONNECT 0x01  stream type u8 (1 = TCP), port u16 LE, hostname (UTF-8)
//   DATA    0x02  bytes
//   CONTINUE 0x03 buffer remaining u32 LE (packets the server can still take)
//   CLOSE   0x04  reason u8
// The server opens with CONTINUE on stream 0: the per-stream buffer size.

export const WispType = { CONNECT: 1, DATA: 2, CONTINUE: 3, CLOSE: 4 } as const;
export const WispReason = {
  UNKNOWN: 0x01, VOLUNTARY: 0x02, NETWORK_ERROR: 0x03,
  INVALID: 0x41, UNREACHABLE: 0x42, TIMEOUT: 0x43, REFUSED: 0x44, TCP_TIMEOUT: 0x47,
  BLOCKED: 0x48, THROTTLED: 0x49, CLIENT_ERROR: 0x81,
} as const;

const MAX_DATA = 64 * 1024;

export function wisp_packet(type: number, id: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.byteLength);
  const dv = new DataView(out.buffer);
  dv.setUint8(0, type);
  dv.setUint32(1, id, true);
  out.set(payload, 5);
  return out;
}

export interface WispStream {
  /** Resolves once the bytes are handed to the WebSocket (waits for server credit). */
  write(data: Uint8Array): Promise<void>;
  close(reason?: number): void;
  /** Resolves with the close reason, whoever closed the stream. */
  readonly closed: Promise<number>;
}

interface StreamState {
  credit: number;
  wake: (() => void) | null;
  done: boolean;
  on_data: (data: Uint8Array) => void;
  finish: (reason: number) => void;
}

export class WispClient {
  #url: string;
  #ws: WebSocket | null = null;
  #ready: Promise<void> | null = null;
  #buffer = 0;
  #next_id = 1;
  #streams = new Map<number, StreamState>();

  constructor(url: string) {
    this.#url = url;
  }

  #connect(): Promise<void> {
    if (this.#ready) return this.#ready;
    this.#ready = new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.#url);
      ws.binaryType = "arraybuffer";
      this.#ws = ws;
      let opened = false;
      ws.onmessage = (event) => {
        const bytes = new Uint8Array(event.data as ArrayBuffer);
        if (bytes.byteLength < 5) return;
        const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const type = dv.getUint8(0);
        const id = dv.getUint32(1, true);
        const payload = bytes.subarray(5);
        if (type === WispType.CONTINUE && id === 0 && !opened) {
          this.#buffer = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true);
          opened = true;
          resolve();
          return;
        }
        const stream = this.#streams.get(id);
        if (!stream) return;
        if (type === WispType.DATA) stream.on_data(payload.slice());
        else if (type === WispType.CONTINUE) {
          stream.credit = new DataView(payload.buffer, payload.byteOffset, 4).getUint32(0, true);
          stream.wake?.();
        } else if (type === WispType.CLOSE) stream.finish(payload[0] ?? WispReason.UNKNOWN);
      };
      const fail = () => {
        if (this.#ws !== ws) return;
        this.#ws = null;
        this.#ready = null;
        if (!opened) reject(new Error(`Wisp relay ${this.#url} unreachable`));
        for (const stream of [...this.#streams.values()]) stream.finish(WispReason.NETWORK_ERROR);
      };
      ws.onclose = fail;
      ws.onerror = fail;
    });
    return this.#ready;
  }

  #send(packet: Uint8Array) {
    if (!this.#ws || this.#ws.readyState !== WebSocket.OPEN) throw new Error("Wisp relay connection lost");
    this.#ws.send(packet);
  }

  async open(hostname: string, port: number, on_data: (data: Uint8Array) => void): Promise<WispStream> {
    await this.#connect();
    const id = this.#next_id;
    this.#next_id = this.#next_id >= 0xfffffffe ? 1 : this.#next_id + 1;
    const name = new TextEncoder().encode(hostname);
    const connect = new Uint8Array(3 + name.byteLength);
    connect[0] = 1;
    new DataView(connect.buffer).setUint16(1, port, true);
    connect.set(name, 3);

    let finish!: (reason: number) => void;
    const closed = new Promise<number>((resolve) => (finish = resolve));
    const state: StreamState = {
      credit: this.#buffer,
      wake: null,
      done: false,
      on_data,
      finish: (reason) => {
        if (state.done) return;
        state.done = true;
        this.#streams.delete(id);
        state.wake?.();
        finish(reason);
      },
    };
    this.#streams.set(id, state);
    this.#send(wisp_packet(WispType.CONNECT, id, connect));

    const client = this;
    return {
      closed,
      async write(data: Uint8Array) {
        for (let off = 0; off < data.byteLength; off += MAX_DATA) {
          while (state.credit <= 0 && !state.done) {
            await new Promise<void>((resolve) => (state.wake = resolve));
            state.wake = null;
          }
          if (state.done) throw new Error("Wisp stream closed");
          state.credit--;
          client.#send(wisp_packet(WispType.DATA, id, data.subarray(off, off + MAX_DATA)));
        }
      },
      close(reason: number = WispReason.VOLUNTARY) {
        if (state.done) return;
        try { client.#send(wisp_packet(WispType.CLOSE, id, Uint8Array.of(reason))); } catch {}
        state.finish(reason);
      },
    };
  }
}
