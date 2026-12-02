import { ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getBrowserProfileDir } from "../config/paths.js";
import { withFileLock } from "../transport/lock.js";
import { isMuseAuthCookieDomain, StoredCookie } from "./cookie-store.js";

interface CdpTarget {
  id: string;
  type: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

class CdpClient {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<
    number,
    { resolve: (v: unknown) => void; reject: (e: Error) => void }
  >();

  private constructor(ws: WebSocket) {
    this.ws = ws;
    this.ws.addEventListener("message", (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as {
          id?: number;
          result?: unknown;
          error?: { message?: string };
        };
        if (msg.id !== undefined) {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            if (msg.error) {
              entry.reject(new Error(msg.error.message || "CDP error"));
            } else {
              entry.resolve(msg.result);
            }
          }
        }
      } catch {
        // ignore malformed frames
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpClient> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        ws.removeEventListener("error", onError);
        resolve();
      };
      const onError = () => {
        ws.removeEventListener("open", onOpen);
        reject(new Error(`Failed to connect CDP WebSocket: ${wsUrl}`));
      };
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onError, { once: true });
    });
    return new CdpClient(ws);
  }

  call<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}

export interface BrowserLoginOptions {
  browser?: "auto" | "chrome" | "edge";
  timeoutMs?: number;
  onStatus?: (msg: string) => void;
}

export function findLocalBrowserExecutable(
  preferred: "auto" | "chrome" | "edge" = "auto",
): string | null {
  const candidates: string[] = [];
  if (process.platform === "win32") {
    const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    const pf = process.env.ProgramFiles || "C:\\Program Files";
    const localApp = process.env.LOCALAPPDATA || "";
    const chromePaths = [
      path.join(pf, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(pf86, "Google", "Chrome", "Application", "chrome.exe"),
      path.join(localApp, "Google", "Chrome", "Application", "chrome.exe"),
    ];
    const edgePaths = [
      path.join(pf86, "Microsoft", "Edge", "Application", "msedge.exe"),
      path.join(pf, "Microsoft", "Edge", "Application", "msedge.exe"),
    ];
    if (preferred === "chrome") candidates.push(...chromePaths, ...edgePaths);
    else if (preferred === "edge") candidates.push(...edgePaths, ...chromePaths);
    else candidates.push(...chromePaths, ...edgePaths);
  } else if (process.platform === "darwin") {
    candidates.push(
      "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    );
  } else {
    candidates.push(
      "/usr/bin/google-chrome",
      "/usr/bin/chromium",
      "/usr/bin/chromium-browser",
      "/usr/bin/microsoft-edge",
    );
  }

  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForDebuggerPort(
  proc: ChildProcess,
  timeoutMs = 15_000,
): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      reject(new Error("Timed out waiting for browser DevTools port"));
    }, timeoutMs);

    const onData = (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const m = buffer.match(/DevTools listening on ws:\/\/[^:]+:(\d+)\//);
      if (m) {
        clearTimeout(timer);
        proc.stderr?.off("data", onData);
        resolve(Number.parseInt(m[1], 10));
      }
    };

    proc.stderr?.on("data", onData);
    proc.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`Browser exited prematurely with code ${code ?? -1}`));
    });
  });
}

async function getPageTarget(port: number): Promise<CdpTarget> {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`);
  const list = (await res.json()) as CdpTarget[];
  const page =
    list.find((t) => t.type === "page" && t.url.includes("muse.ai")) ??
    list.find((t) => t.type === "page");
  if (!page?.webSocketDebuggerUrl) {
    throw new Error("No debuggable page target exposed by browser");
  }
  return page;
}

/**
 * Two-phase clean browser login for https://muse.ai/:
 * Phase 1: Launches Chrome/Edge WITHOUT `--remote-debugging-port` or automation
 * flags so Meta/Google sign-in treats it as a standard browser. User signs in
 * and closes the browser window.
 * Phase 2: Launches headless Chrome/Edge with `--remote-debugging-port=0` on
 * the same profile directory to extract `hatch_sess` and Muse cookies via CDP.
 */
export async function loginWithBrowser(
  options: BrowserLoginOptions = {},
): Promise<StoredCookie[]> {
  const exe = findLocalBrowserExecutable(options.browser ?? "auto");
  if (!exe) {
    throw new Error(
      "Could not find Google Chrome or Microsoft Edge. Use `auth import` instead.",
    );
  }

  const profileDir = getBrowserProfileDir();
  fs.mkdirSync(profileDir, { recursive: true });
  const startUrl = "https://muse.ai/";

  options.onStatus?.(
    `Opening clean browser (${path.basename(exe)}) without remote-debugging flags...\n` +
      "1) Sign in to Meta Muse (https://muse.ai/) in the opened window.\n" +
      "2) Once the Muse chat loads, CLOSE that browser window to finish cookie capture.",
  );

  const loginProc = spawn(
    exe,
    [
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      startUrl,
    ],
    { stdio: "ignore", windowsHide: false },
  );

  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        loginProc.kill();
      } catch {
        // ignore
      }
      reject(new Error("Timed out waiting for login browser window to close."));
    }, options.timeoutMs ?? 300_000);

    loginProc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    loginProc.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });

  await sleep(800);
  options.onStatus?.("Extracting session cookies from saved browser profile...");

  const cdpProc = spawn(
    exe,
    [
      "--headless=new",
      "--remote-debugging-port=0",
      `--user-data-dir=${profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      startUrl,
    ],
    { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
  );

  let client: CdpClient | null = null;
  try {
    const port = await waitForDebuggerPort(cdpProc);
    await sleep(1000);
    const target = await getPageTarget(port);
    client = await CdpClient.connect(target.webSocketDebuggerUrl!);
    await client.call("Network.enable");
    await client.call("Runtime.enable");

    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const { cookies } = await client.call<{ cookies: StoredCookie[] }>(
        "Network.getAllCookies",
      );
      const museCookies = cookies.filter((c) => isMuseAuthCookieDomain(c.domain));
      const hasHatchSess = museCookies.some(
        (c) => c.name === "hatch_sess" && c.value.length > 5,
      );
      if (hasHatchSess) {
        return museCookies;
      }
      await sleep(500);
    }

    throw new Error(
      "Muse session cookie (`hatch_sess`) was not found in the browser profile. Make sure you completed sign-in on https://muse.ai/ before closing the browser window.",
    );
  } finally {
    client?.close();
    try {
      cdpProc.kill();
    } catch {
      // ignore
    }
  }
}

/**
 * Silent headless cookie refresh using the persistent `browser-profile/`
 * created during `auth login`. Opens https://muse.ai/ in headless Chrome/Edge
 * so existing Meta SSO cookies can silently re-issue `hatch_sess` if expired.
 * Returns `null` if no profile exists or interactive sign-in is required.
 */
export async function refreshCookiesWithBrowserProfile(
  options: {
    browser?: "auto" | "chrome" | "edge";
    timeoutMs?: number;
  } = {},
): Promise<StoredCookie[] | null> {
  if (process.env.MUSE_NO_BROWSER_REFRESH === "1") {
    return null;
  }

  const profileDir = getBrowserProfileDir();
  if (!fs.existsSync(profileDir)) {
    return null;
  }

  const exe = findLocalBrowserExecutable(options.browser ?? "auto");
  if (!exe) {
    return null;
  }

  const startUrl = "https://muse.ai/";
  const timeoutMs = options.timeoutMs ?? 20_000;

  return withFileLock(
    "browser-refresh",
    async () => {
      const cdpProc = spawn(
        exe,
        [
          "--headless=new",
          "--remote-debugging-port=0",
          `--user-data-dir=${profileDir}`,
          "--no-first-run",
          "--no-default-browser-check",
          "--disable-gpu",
          startUrl,
        ],
        { stdio: ["ignore", "ignore", "pipe"], windowsHide: true },
      );

      let client: CdpClient | null = null;
      try {
        const port = await waitForDebuggerPort(cdpProc, 15_000);
        await sleep(500);
        const target = await getPageTarget(port);
        client = await CdpClient.connect(target.webSocketDebuggerUrl!);
        await client.call("Network.enable");
        await client.call("Runtime.enable");

        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          const checkRes = await client
            .call<{
              result?: {
                value?: {
                  host: string;
                  ok: boolean;
                };
              };
            }>("Runtime.evaluate", {
              expression: `(async () => {
                if (location.hostname !== 'muse.ai') return { host: location.hostname, ok: false };
                try {
                  const r = await fetch('/api/auth/check', { method: 'POST', credentials: 'same-origin' });
                  const j = await r.json().catch(() => null);
                  return { host: location.hostname, ok: Boolean(r.ok && j && j.access_token) };
                } catch {
                  return { host: location.hostname, ok: false };
                }
              })()`,
              awaitPromise: true,
              returnByValue: true,
            })
            .catch(() => null);

          const st = checkRes?.result?.value;
          if (st?.host === "muse.ai" && st.ok) {
            await sleep(250);
            const { cookies } = await client.call<{ cookies: StoredCookie[] }>(
              "Network.getAllCookies",
            );
            const museCookies = cookies.filter((c) =>
              isMuseAuthCookieDomain(c.domain),
            );
            if (
              museCookies.some(
                (c) => c.name === "hatch_sess" && c.value.length > 5,
              )
            ) {
              return museCookies;
            }
          }

          await sleep(500);
        }

        return null;
      } catch {
        return null;
      } finally {
        client?.close();
        try {
          cdpProc.kill();
        } catch {
          // ignore
        }
      }
    },
    { timeoutMs: 35_000, staleMs: 60_000 },
  );
}
