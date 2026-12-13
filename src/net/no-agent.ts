// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// Stands in for tombl's guest agent (packages/linux-guest/src/agent.ts) in the
// vendored network.ts. The course guest has no agent: it configures eth0 itself
// from the kernel's ip= argument, and the page attaches the NIC with
// attachEthernet() instead of network.attach(agent).

export interface GuestAgent {
  readonly fs: { stat(path: string): Promise<unknown> };
  run(argv: string[]): Promise<{ status: { success: boolean; code: number }; stdout: Uint8Array; stderr: Uint8Array }>;
}

export function wait_for_agent(_agent: GuestAgent, _machine: unknown): Promise<void> {
  return Promise.reject(new Error("no guest agent in this build; use attachEthernet()"));
}
