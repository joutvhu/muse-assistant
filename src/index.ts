#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "./cli/index.js";

export * from "./cli/index.js";
export * from "./core/auth/cdp-browser.js";
export * from "./core/auth/cookie-store.js";
export * from "./core/auth/muse-auth.js";
export * from "./core/client.js";
export * from "./core/config/device.js";
export * from "./core/config/paths.js";
export * from "./core/media/media-download.js";
export * from "./core/protocol/muse-api.js";
export * from "./core/protocol/routes-baseline.js";
export * from "./core/protocol/schema-sync.js";
export * from "./core/sessions/local-store.js";
export * from "./core/transport/gateway.js";
export * from "./core/transport/http-client.js";
export * from "./core/transport/lock.js";
export * from "./core/transport/noise-xx.js";
export * from "./core/transport/protobuf-codec.js";
export * from "./mcp/format.js";
export * from "./mcp/server.js";

function isExecutedAsMain(): boolean {
  if (!process.argv[1]) return false;
  try {
    const entryPath = fs.realpathSync(process.argv[1]);
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return path.resolve(entryPath) === path.resolve(selfPath);
  } catch {
    return false;
  }
}

if (isExecutedAsMain()) {
  runCli(process.argv).catch((err) => {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Error: ${msg}`);
    process.exit(1);
  });
}
