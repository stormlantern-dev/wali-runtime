// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// The guest's network with ?net=clean: tombl's userspace TCP/IP stack
// (vendored network.ts) on the guest's NIC, each outbound TCP session carried
// as one stream on a Wisp relay.
//
// DNS never leaves the page. An A query gets a fake address from 198.18.0.0/15
// (the benchmarking range, never routed), and the page remembers which name it
// stands for. When the guest connects to that address, the Wisp CONNECT carries
// the name, so the relay resolves it and applies its allowlist. AAAA and other
// types get an empty NOERROR answer (tombl's stack only answers A).
//
// Guest addressing is tombl's: guest 192.0.2.2/24, gateway and DNS 192.0.2.1.

import { attachEthernet, createNetwork, type TcpSession } from "../../tombl/linux-guest/src/network.ts";
import { WispClient, WispReason, type WispStream } from "./wisp-client.ts";

const FAKE_BASE = (198 << 24) | (18 << 16); // 198.18.0.0
const FAKE_SIZE = 1 << 17; // /15

const ip_string = (n: number) => [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join(".");
const is_ipv4 = (s: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s);

export interface CleanNetworkOptions {
  /** Wisp relay, e.g. ws://localhost:8093/ */
  relay: string;
  /** One line per stream; defaults to console.debug. */
  log?: (line: string) => void;
}

export function cleanNetwork({ relay, log = (l) => console.debug("[net]", l) }: CleanNetworkOptions) {
  const wisp = new WispClient(relay);
  const by_name = new Map<string, string>();
  const by_address = new Map<string, string>();
  let next_fake = 1;

  function fake_address(name: string): string {
    let address = by_name.get(name);
    if (address) return address;
    if (next_fake >= FAKE_SIZE - 1) throw new Error("fake DNS range exhausted");
    address = ip_string((FAKE_BASE + next_fake++) >>> 0);
    by_name.set(name, address);
    by_address.set(address, name);
    return address;
  }

  async function connect_tcp(session: TcpSession) {
    const { hostname: address, port } = session.target;
    // Connections to the gateway itself (tombl maps them to 127.0.0.1) and to
    // addresses the guest did not get from our DNS go out as IP literals; the
    // relay refuses those.
    const host = by_address.get(address) ?? address;
    const reader = session.readable.getReader();
    const writer = session.writable.getWriter();
    let to_guest = Promise.resolve();
    let sent = 0, received = 0;
    let stream: WispStream | undefined;
    try {
      stream = await wisp.open(host, port, (data) => {
        received += data.byteLength;
        to_guest = to_guest.then(() => writer.write(data)).catch(() => stream?.close(WispReason.CLIENT_ERROR));
      });
    } catch (error) {
      log(`${host}:${port} relay unreachable`);
      throw error;
    }
    const opened: WispStream = stream;
    const started = performance.now();
    const on_abort = () => opened.close(WispReason.VOLUNTARY);
    session.signal.addEventListener("abort", on_abort, { once: true });

    // Guest → relay. Wisp v1 has no half-close, so a FIN from the guest just
    // ends this loop; the stream stays open until the remote side closes.
    const upstream = (async () => {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        sent += value.byteLength;
        await opened.write(value);
      }
    })().catch(() => opened.close(WispReason.CLIENT_ERROR));

    const reason = await opened.closed;
    session.signal.removeEventListener("abort", on_abort);
    await to_guest;
    log(`${host}:${port} closed 0x${reason.toString(16).padStart(2, "0")} after ${Math.round(performance.now() - started)} ms, ${sent} B up, ${received} B down`);
    void upstream;
    if (reason === WispReason.VOLUNTARY) {
      await writer.close().catch(() => {});
    } else {
      const error = new Error(`Wisp stream closed: 0x${reason.toString(16)}`);
      await writer.abort(error).catch(() => {});
      reader.cancel(error).catch(() => {});
    }
  }

  const network = createNetwork({
    connectTcp: connect_tcp,
    async resolveDns(hostname) {
      const name = hostname.toLowerCase().replace(/\.$/, "");
      if (!name || name === "localhost") return [];
      if (is_ipv4(name)) return [name];
      return [fake_address(name)];
    },
  });
  const attachment = attachEthernet(network);
  return {
    /** The NIC for bootMachine's plugins. */
    device: attachment.device,
    /** The guest's address, e.g. 192.0.2.2. */
    address: attachment.address,
    /** Gateway and DNS server, 192.0.2.1. */
    gateway: network.gateway,
    close: () => network.close(),
  };
}
