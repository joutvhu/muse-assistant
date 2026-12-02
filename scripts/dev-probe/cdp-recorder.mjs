import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { findLocalBrowserExecutable, getBrowserProfileDir } from "../../dist/index.js";
import { CAPTURES_DIR, ensureDir, makeTimestampSlug, writeJsonUtf8 } from "./paths.mjs";
import { redactObject } from "./redact.mjs";

const exe = findLocalBrowserExecutable("auto");
if (!exe) {
  console.error("Could not find Chrome or Edge for CDP recording.");
  process.exit(1);
}

const sourceProfile = getBrowserProfileDir();
const captureDir = ensureDir(path.join(CAPTURES_DIR, `capture-${makeTimestampSlug()}`));
const tempProfile = ensureDir(path.join(captureDir, "profile"));

if (fs.existsSync(sourceProfile)) {
  fs.cpSync(sourceProfile, tempProfile, { recursive: true, force: true });
}

console.log(`Launching ${path.basename(exe)} with CDP capture -> ${captureDir}`);
console.log("Interact with https://muse.ai/ (e.g. upload a file or generate media), then CLOSE the browser window.");

const proc = spawn(
  exe,
  [
    "--remote-debugging-port=0",
    `--user-data-dir=${tempProfile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "https://muse.ai/",
  ],
  { stdio: ["ignore", "ignore", "pipe"] },
);

const port = await new Promise((resolve, reject) => {
  let buf = "";
  proc.stderr.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    const m = buf.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//);
    if (m) resolve(Number.parseInt(m[1], 10));
  });
  proc.once("exit", (code) => reject(new Error(`Browser exited (${code})`)));
});

const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = targets.find((t) => t.type === "page") ?? targets[0];
if (!page?.webSocketDebuggerUrl) {
  console.error("No CDP page target found.");
  process.exit(1);
}

const ws = new WebSocket(page.webSocketDebuggerUrl);
const records = [];
let nextId = 1;

ws.addEventListener("open", () => {
  ws.send(JSON.stringify({ id: nextId++, method: "Network.enable" }));
});

ws.addEventListener("message", (ev) => {
  try {
    const msg = JSON.parse(String(ev.data));
    if (
      msg.method === "Network.requestWillBeSent" ||
      msg.method === "Network.responseReceived" ||
      msg.method === "Network.webSocketCreated"
    ) {
      records.push(redactObject(msg));
    }
  } catch {
    // ignore
  }
});

await new Promise((resolve) => proc.once("exit", resolve));
ws.close();

const outPath = writeJsonUtf8(path.join(captureDir, "network-events.json"), {
  capturedAt: new Date().toISOString(),
  count: records.length,
  records,
});
console.log(`Saved ${records.length} redacted network events -> ${outPath}`);
