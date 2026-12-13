#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// A small Wisp v1 relay (github.com/MercuryWorkshop/wisp-protocol) for the
// course guest, with no dependencies: the WebSocket side is a minimal RFC 6455
// server on node:http.
//
// Policy, per stream:
//   - TCP only (UDP CONNECT is refused with 0x41);
//   - ports 443 and 80 only (0x41 otherwise);
//   - the hostname must be on the allowlist, exactly (0x48 otherwise), and must
//     not be an IP literal (0x48);
//   - it is resolved here, and every address must be public: no loopback,
//     private, link-local, CGNAT, multicast or reserved ranges (0x48). The
//     socket connects to the vetted address, so a second lookup cannot
//     rebind it.
// One log line per stream.
//
// usage: node wisp-relay.mjs [--port 8093] [--host 127.0.0.1] [--allow a,b,c]

import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { connect, isIP } from "node:net";
import { lookup } from "node:dns/promises";

const DEFAULT_ALLOW = [
  "crates.io", "index.crates.io", "static.crates.io", "github.com", "codeload.github.com",
  "objects.githubusercontent.com", "raw.githubusercontent.com",
];
const PORTS = new Set([443, 80]);
const BUFFER = 128; // packets per stream (the CONTINUE we advertise)
const CONNECT_TIMEOUT_MS = 10_000;

const T = { CONNECT: 1, DATA: 2, CONTINUE: 3, CLOSE: 4 };
const R = {
  UNKNOWN: 0x01, VOLUNTARY: 0x02, NETWORK_ERROR: 0x03, INVALID: 0x41, UNREACHABLE: 0x42,
  TIMEOUT: 0x43, REFUSED: 0x44, TCP_TIMEOUT: 0x47, BLOCKED: 0x48, CLIENT_ERROR: 0x81,
};

const args = process.argv.slice(2);
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : fallback; };
const listen_port = +opt("--port", "8093");
const listen_host = opt("--host", "127.0.0.1");
const allow = new Set(opt("--allow", DEFAULT_ALLOW.join(",")).split(",").map((h) => h.trim().toLowerCase()).filter(Boolean));

const log = (line) => console.log(`${new Date().toISOString()} ${line}`);

// --- address policy ---------------------------------------------------------

function v4_number(a) { return a.split(".").reduce((n, p) => (n << 8) | +p, 0) >>> 0; }
const V4_BLOCKED = [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
].map(([a, bits]) => [v4_number(a), bits]);

function v4_public(a) {
  const n = v4_number(a);
  return !V4_BLOCKED.some(([base, bits]) => (n >>> (32 - bits)) === (base >>> (32 - bits)));
}

function v6_public(a) {
  const s = a.toLowerCase();
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return v4_public(mapped[1]);
  if (s === "::" || s === "::1") return false;
  const first = parseInt(s.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return false; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((first & 0xff00) === 0xff00) return false; // multicast
  if (s.startsWith("64:ff9b:") || s.startsWith("2001:db8:") || s.startsWith("100::")) return false;
  if (s.startsWith("::")) return false; // other IPv4-compatible / reserved
  return true;
}

const is_public = (address, family) => (family === 4 ? v4_public(address) : v6_public(address));

// --- one Wisp stream --------------------------------------------------------

async function open_stream(session, id, payload) {
  const started = Date.now();
  const type = payload[0];
  const port = payload.length >= 3 ? payload.readUInt16LE(1) : 0;
  const host = payload.subarray(3).toString("utf8").toLowerCase().replace(/\.$/, "");
  const stream = { socket: null, received: 0, up: 0, down: 0, closed: false };
  session.streams.set(id, stream);
  const finish = (reason, why, send = true) => {
    if (stream.closed) return;
    stream.closed = true;
    session.streams.delete(id);
    if (send) session.send(T.CLOSE, id, Buffer.of(reason));
    stream.socket?.destroy();
    log(`${session.peer} #${id} ${host}:${port} ${why} close=0x${reason.toString(16).padStart(2, "0")} ` +
      `up=${stream.up} down=${stream.down} ${Date.now() - started}ms`);
  };
  stream.finish = finish;

  if (type !== 1) return finish(R.INVALID, "refused: not TCP");
  if (!PORTS.has(port)) return finish(R.INVALID, "refused: port");
  if (!host || isIP(host)) return finish(R.BLOCKED, "refused: IP literal");
  if (!allow.has(host)) return finish(R.BLOCKED, "refused: not on allowlist");

  let addresses;
  try {
    addresses = await lookup(host, { all: true, order: "ipv4first" });
  } catch (error) {
    return finish(R.UNREACHABLE, `refused: lookup ${error.code || error.message}`);
  }
  if (stream.closed) return;
  if (!addresses.length || !addresses.every((a) => is_public(a.address, a.family))) {
    return finish(R.BLOCKED, "refused: resolves to a non-public address");
  }
  const target = addresses.find((a) => a.family === 4) || addresses[0];

  const socket = connect({ host: target.address, port, noDelay: true });
  stream.socket = socket;
  const timer = setTimeout(() => finish(R.TIMEOUT, "connect timeout"), CONNECT_TIMEOUT_MS);
  socket.once("connect", () => clearTimeout(timer));
  socket.on("data", (chunk) => {
    stream.down += chunk.length;
    if (!session.send(T.DATA, id, chunk)) {
      socket.pause();
      session.paused.add(socket);
    }
  });
  socket.on("end", () => finish(R.VOLUNTARY, `ok ${target.address}`));
  socket.on("close", () => finish(R.VOLUNTARY, `ok ${target.address}`));
  socket.on("error", (error) => {
    clearTimeout(timer);
    const reason = error.code === "ECONNREFUSED" ? R.REFUSED
      : error.code === "ETIMEDOUT" ? R.TCP_TIMEOUT
      : error.code === "EHOSTUNREACH" || error.code === "ENETUNREACH" ? R.UNREACHABLE
      : R.NETWORK_ERROR;
    finish(reason, `error ${error.code || error.message}`);
  });
  // Data the client sent before the lookup finished.
  for (const chunk of stream.early ?? []) socket.write(chunk);
  stream.early = null;
}

function stream_data(session, id, data) {
  const stream = session.streams.get(id);
  if (!stream || stream.closed) return;
  stream.up += data.length;
  if (stream.socket) stream.socket.write(data);
  else (stream.early ??= []).push(Buffer.from(data));
  // Credit back once half the buffer is used, after the socket has drained.
  if (++stream.received >= BUFFER / 2) {
    stream.received = 0;
    const grant = () => !stream.closed && session.send(T.CONTINUE, id, u32(BUFFER));
    if (stream.socket?.writableNeedDrain) stream.socket.once("drain", grant);
    else grant();
  }
}

const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };

// --- WebSocket (RFC 6455, server side) --------------------------------------

function ws_frame(opcode, payload) {
  const len = payload.length;
  const head = len < 126 ? Buffer.alloc(2) : len < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (len < 126) head[1] = len;
  else if (len < 65536) { head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([head, payload]);
}

function serve(socket, peer) {
  socket.setNoDelay(true);
  const session = {
    peer,
    streams: new Map(),
    paused: new Set(),
    send(type, id, payload) {
      const packet = Buffer.alloc(5 + payload.length);
      packet[0] = type;
      packet.writeUInt32LE(id, 1);
      payload.copy ? payload.copy(packet, 5) : packet.set(payload, 5);
      return socket.write(ws_frame(2, packet));
    },
  };
  socket.on("drain", () => { for (const s of session.paused) s.resume(); session.paused.clear(); });

  let buffered = Buffer.alloc(0);
  let fragments = [];
  socket.on("data", (chunk) => {
    buffered = buffered.length ? Buffer.concat([buffered, chunk]) : chunk;
    for (;;) {
      if (buffered.length < 2) return;
      const fin = buffered[0] & 0x80, opcode = buffered[0] & 0x0f;
      const masked = buffered[1] & 0x80;
      let len = buffered[1] & 0x7f, off = 2;
      if (len === 126) { if (buffered.length < 4) return; len = buffered.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (buffered.length < 10) return; len = Number(buffered.readBigUInt64BE(2)); off = 10; }
      if (!masked) { socket.destroy(); return; } // clients must mask
      if (buffered.length < off + 4 + len) return;
      const mask = buffered.subarray(off, off + 4);
      const data = Buffer.from(buffered.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i & 3];
      buffered = buffered.subarray(off + 4 + len);
      if (opcode === 8) { socket.end(ws_frame(8, data.subarray(0, 2))); return; }
      if (opcode === 9) { socket.write(ws_frame(10, data)); continue; }
      if (opcode === 10) continue;
      if (opcode !== 0) fragments = [];
      fragments.push(data);
      if (!fin) continue;
      const message = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
      fragments = [];
      if (opcode === 1 || message.length < 5) continue; // Wisp is binary
      wisp_packet(session, message);
    }
  });
  const teardown = () => {
    for (const stream of [...session.streams.values()]) stream.finish(R.NETWORK_ERROR, "client gone", false);
  };
  socket.on("close", teardown);
  socket.on("error", teardown);
  session.send(T.CONTINUE, 0, u32(BUFFER));
}

function wisp_packet(session, message) {
  const type = message[0], id = message.readUInt32LE(1), payload = message.subarray(5);
  if (type === T.CONNECT) {
    if (session.streams.has(id) || id === 0) return session.send(T.CLOSE, id, Buffer.of(R.INVALID));
    open_stream(session, id, Buffer.from(payload)).catch((error) => {
      session.streams.get(id)?.finish(R.UNKNOWN, `error ${error.message}`);
    });
  } else if (type === T.DATA) stream_data(session, id, payload);
  else if (type === T.CLOSE) session.streams.get(id)?.finish(payload[0] ?? R.UNKNOWN, "closed by client", false);
}

const server = createServer((req, res) => { res.writeHead(426, { "content-type": "text/plain" }).end("Wisp relay: WebSocket only\n"); });
server.on("upgrade", (req, socket) => {
  const key = req.headers["sec-websocket-key"];
  if (req.headers.upgrade?.toLowerCase() !== "websocket" || !key) { socket.destroy(); return; }
  const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  const peer = `${req.socket.remoteAddress}:${req.socket.remotePort}`;
  log(`${peer} connected (origin ${req.headers.origin || "-"})`);
  serve(socket, peer);
});
server.listen(listen_port, listen_host, () => {
  log(`Wisp relay on ws://${listen_host}:${listen_port}/ allow=${[...allow].join(",")} ports=${[...PORTS].join(",")}`);
});
