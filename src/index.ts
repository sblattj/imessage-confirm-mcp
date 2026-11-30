#!/usr/bin/env bun
// stdio entry point.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { configFromEnv, createServer } from "./server.ts";
import { installCleanup, sweepStaleSnapshots } from "./snapshot.ts";
import { log } from "./log.ts";

installCleanup();
sweepStaleSnapshots();
const cfg = configFromEnv();
const { server, close } = createServer(cfg);
process.stdin.on("close", () => {
  close();
  process.exit(0);
});
await server.connect(new StdioServerTransport());
log(`ready (dryRun=${cfg.dryRun} noSend=${cfg.noSend} allowlist=${cfg.allowlist.length} forceLaunchd=${!!cfg.snapshot.forceLaunchd})`);
