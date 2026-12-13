// SPDX-License-Identifier: MIT
// Copyright (c) 2026 Dirk Louwers
//
// The page-side entry: tombl's kernel API plus the ?net=clean network.
export * from "../tombl/kernel/src/index.ts";
export { cleanNetwork, type CleanNetworkOptions } from "./net/clean-network.ts";
