import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getCookiesPath, getDataDir, getMasterKeyPath } from "../config/paths.js";
import { withFileLock } from "../transport/lock.js";

export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

interface EncryptedEnvelope {
  v: 1;
  iv: string;
  tag: string;
  data: string;
  updatedAt: string;
}

interface KeyFile {
  dpapi?: string;
  raw?: string;
}

const KEY_CACHE = new Map<string, Buffer>();

function ensureDataDir(): void {
  fs.mkdirSync(getDataDir(), { recursive: true });
}

function dpapiProtect(plain: Buffer): string {
  const b64 = plain.toString("base64");
  const script =
    `Add-Type -AssemblyName System.Security; ` +
    `$bytes = [Convert]::FromBase64String('${b64}'); ` +
    `$enc = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
    `[Convert]::ToBase64String($enc)`;
  return execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true },
  ).trim();
}

function dpapiUnprotect(protectedB64: string): Buffer {
  const script =
    `Add-Type -AssemblyName System.Security; ` +
    `$bytes = [Convert]::FromBase64String('${protectedB64}'); ` +
    `$dec = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser); ` +
    `[Convert]::ToBase64String($dec)`;
  const out = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true },
  ).trim();
  return Buffer.from(out, "base64");
}

function getOrCreateMasterKey(keyPath = getMasterKeyPath()): Buffer {
  const cached = KEY_CACHE.get(keyPath);
  if (cached) return cached;

  ensureDataDir();
  if (fs.existsSync(keyPath)) {
    const raw = JSON.parse(fs.readFileSync(keyPath, "utf8")) as KeyFile;
    if (raw.dpapi && process.platform === "win32") {
      const key = dpapiUnprotect(raw.dpapi);
      KEY_CACHE.set(keyPath, key);
      return key;
    }
    if (raw.raw) {
      const key = Buffer.from(raw.raw, "base64");
      KEY_CACHE.set(keyPath, key);
      return key;
    }
    throw new Error(`Unreadable master key format at ${keyPath}`);
  }

  const key = crypto.randomBytes(32);
  const payload: KeyFile =
    process.platform === "win32"
      ? { dpapi: dpapiProtect(key) }
      : { raw: key.toString("base64") };

  fs.mkdirSync(path.dirname(keyPath), { recursive: true });
  fs.writeFileSync(keyPath, JSON.stringify(payload, null, 2), {
    encoding: "utf8",
    mode: 0o600,
  });
  KEY_CACHE.set(keyPath, key);
  return key;
}

function normalizeDomain(domain: string): string {
  return domain.trim().toLowerCase().replace(/^\./, "");
}

function domainMatches(cookieDomain: string, requestHost: string): boolean {
  const cd = normalizeDomain(cookieDomain);
  const rh = requestHost.trim().toLowerCase();
  return rh === cd || rh.endsWith(`.${cd}`);
}

function pathMatches(cookiePath: string, requestPath: string): boolean {
  const cp = cookiePath || "/";
  if (requestPath === cp) return true;
  if (cp === "/") return true;
  return requestPath.startsWith(cp.endsWith("/") ? cp : `${cp}/`);
}

export function isMuseAuthCookieDomain(rawDomain: string): boolean {
  const d = normalizeDomain(rawDomain);
  return (
    d === "muse.ai" ||
    d.endsWith(".muse.ai") ||
    d === "metaaivm.com" ||
    d.endsWith(".metaaivm.com")
  );
}

export function parseSetCookieHeader(
  headerValue: string,
  requestUrl: string,
): StoredCookie | null {
  const url = new URL(requestUrl);
  const parts = headerValue.split(";").map((p) => p.trim());
  const first = parts.shift();
  if (!first) return null;
  const eqIdx = first.indexOf("=");
  if (eqIdx <= 0) return null;

  const name = first.slice(0, eqIdx).trim();
  const value = first.slice(eqIdx + 1).trim();
  let domain = url.hostname;
  let cookiePath = "/";
  let expires: number | undefined;
  let httpOnly = false;
  let secure = false;
  let sameSite: string | undefined;

  for (const attr of parts) {
    const [rawK, ...rawV] = attr.split("=");
    const k = rawK.trim().toLowerCase();
    const v = rawV.join("=").trim();
    if (k === "domain" && v) {
      domain = normalizeDomain(v);
    } else if (k === "path" && v) {
      cookiePath = v;
    } else if (k === "max-age" && v) {
      const secs = Number.parseInt(v, 10);
      if (!Number.isNaN(secs)) {
        expires = Math.floor(Date.now() / 1000) + secs;
      }
    } else if (k === "expires" && v && expires === undefined) {
      const ms = Date.parse(v);
      if (!Number.isNaN(ms)) {
        expires = Math.floor(ms / 1000);
      }
    } else if (k === "httponly") {
      httpOnly = true;
    } else if (k === "secure") {
      secure = true;
    } else if (k === "samesite" && v) {
      sameSite = v;
    }
  }

  return {
    name,
    value,
    domain: normalizeDomain(domain),
    path: cookiePath,
    expires,
    httpOnly,
    secure,
    sameSite,
  };
}

export class CookieStore {
  private cookies: StoredCookie[] = [];
  private loaded = false;
  private loadedMtimeMs = -1;

  constructor(
    private readonly filePath = getCookiesPath(),
    private readonly keyPath = getMasterKeyPath(),
  ) {}

  load(): void {
    let mtimeMs = -1;
    try {
      mtimeMs = fs.statSync(this.filePath).mtimeMs;
    } catch {
      if (!this.loaded) {
        this.cookies = [];
        this.loaded = true;
      }
      this.loadedMtimeMs = -1;
      return;
    }
    if (this.loaded && mtimeMs === this.loadedMtimeMs) return;

    const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as EncryptedEnvelope;
    const key = getOrCreateMasterKey(this.keyPath);
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(raw.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(raw.tag, "base64"));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(raw.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
    const parsed = JSON.parse(plain) as { cookies?: StoredCookie[] };
    this.cookies = Array.isArray(parsed.cookies) ? parsed.cookies : [];
    this.loaded = true;
    this.loadedMtimeMs = mtimeMs;
  }

  reload(): void {
    this.loaded = false;
    this.loadedMtimeMs = -1;
    this.load();
  }

  save(): void {
    this.load();
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const key = getOrCreateMasterKey(this.keyPath);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const plain = JSON.stringify({ cookies: this.cookies });
    const encrypted = Buffer.concat([
      cipher.update(plain, "utf8"),
      cipher.final(),
    ]);
    const envelope: EncryptedEnvelope = {
      v: 1,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: encrypted.toString("base64"),
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(envelope, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, this.filePath);
    try {
      this.loadedMtimeMs = fs.statSync(this.filePath).mtimeMs;
    } catch {
      this.loadedMtimeMs = -1;
    }
  }

  upsertMany(incoming: StoredCookie[]): void {
    this.load();
    const now = Math.floor(Date.now() / 1000);
    for (const item of incoming) {
      const normalized: StoredCookie = {
        ...item,
        domain: normalizeDomain(item.domain),
        path: item.path || "/",
      };
      const idx = this.cookies.findIndex(
        (c) =>
          c.name === normalized.name &&
          normalizeDomain(c.domain) === normalized.domain &&
          c.path === normalized.path,
      );
      if (normalized.expires !== undefined && normalized.expires > 0 && normalized.expires <= now) {
        if (idx !== -1) this.cookies.splice(idx, 1);
        continue;
      }
      if (normalized.value === "") {
        if (idx !== -1) this.cookies.splice(idx, 1);
        continue;
      }
      if (idx !== -1) {
        this.cookies[idx] = normalized;
      } else {
        this.cookies.push(normalized);
      }
    }
  }

  replaceAll(incoming: StoredCookie[]): void {
    this.loaded = true;
    try {
      this.loadedMtimeMs = fs.statSync(this.filePath).mtimeMs;
    } catch {
      this.loadedMtimeMs = -1;
    }
    this.cookies = [];
    this.upsertMany(incoming);
    this.save();
  }

  async applySetCookies(requestUrl: string, headers: string[]): Promise<boolean> {
    if (headers.length === 0) return false;
    const parsed: StoredCookie[] = [];
    for (const h of headers) {
      const c = parseSetCookieHeader(h, requestUrl);
      if (c) parsed.push(c);
    }
    if (parsed.length === 0) return false;
    await withFileLock("cookies-file", async () => {
      this.reload();
      this.upsertMany(parsed);
      this.save();
    });
    return true;
  }

  async upsertManyLocked(incoming: StoredCookie[]): Promise<void> {
    if (incoming.length === 0) return;
    await withFileLock("cookies-file", async () => {
      this.reload();
      this.upsertMany(incoming);
      this.save();
    });
  }

  getFileMtimeMs(): number {
    this.load();
    return this.loadedMtimeMs;
  }

  getMatchingCookies(requestUrl: string): StoredCookie[] {
    this.load();
    const url = new URL(requestUrl);
    const now = Math.floor(Date.now() / 1000);
    const isHttps = url.protocol === "https:";
    return this.cookies.filter((c) => {
      if (c.expires !== undefined && c.expires > 0 && c.expires <= now) {
        return false;
      }
      if (c.secure && !isHttps) return false;
      return (
        domainMatches(c.domain, url.hostname) &&
        pathMatches(c.path, url.pathname || "/")
      );
    });
  }

  getCookieHeader(requestUrl: string): string {
    const matched = this.getMatchingCookies(requestUrl);
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  getCookieValue(name: string, domainSuffix = "muse.ai"): string | undefined {
    this.load();
    const now = Math.floor(Date.now() / 1000);
    const match = this.cookies.find(
      (c) =>
        c.name === name &&
        domainMatches(c.domain, domainSuffix) &&
        (c.expires === undefined || c.expires <= 0 || c.expires > now),
    );
    return match?.value;
  }

  clear(): void {
    this.loaded = true;
    this.loadedMtimeMs = -1;
    this.cookies = [];
    if (fs.existsSync(this.filePath)) {
      fs.unlinkSync(this.filePath);
    }
  }

  summarize(): {
    hasStore: boolean;
    totalCookies: number;
    cookieNames: string[];
    hasHatchSess: boolean;
    missingRecommended: string[];
  } {
    this.load();
    const names = [...new Set(this.cookies.map((c) => c.name))].sort();
    const hasHatchSess = Boolean(this.getCookieValue("hatch_sess", "muse.ai"));
    const missingRecommended: string[] = [];
    if (!hasHatchSess) missingRecommended.push("hatch_sess");
    return {
      hasStore: fs.existsSync(this.filePath),
      totalCookies: this.cookies.length,
      cookieNames: names,
      hasHatchSess,
      missingRecommended,
    };
  }
}

/**
 * Parses JSON cookie arrays (Chrome/CDP/Cookie-Editor), `{"cookies": {...}}` maps,
 * Netscape `cookies.txt` exports, or a raw `Cookie: a=1; b=2` header string.
 */
export function parseCookieImport(input: string): StoredCookie[] {
  const trimmed = input.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith("[") || trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as
      | Array<Record<string, unknown>>
      | { cookies?: Array<Record<string, unknown>> | Record<string, string> }
      | Record<string, string>;

    if (Array.isArray(parsed)) {
      const out: StoredCookie[] = [];
      for (const item of parsed) {
        const name = typeof item.name === "string" ? item.name : "";
        const value = typeof item.value === "string" ? item.value : "";
        if (!name) continue;
        const domain = typeof item.domain === "string" ? item.domain : "muse.ai";
        const cookiePath = typeof item.path === "string" ? item.path : "/";
        const expiresRaw =
          typeof item.expires === "number"
            ? item.expires
            : typeof item.expirationDate === "number"
              ? item.expirationDate
              : undefined;
        out.push({
          name,
          value,
          domain: normalizeDomain(domain),
          path: cookiePath,
          expires: expiresRaw && expiresRaw > 0 ? Math.floor(expiresRaw) : undefined,
          httpOnly: Boolean(item.httpOnly),
          secure: item.secure === undefined ? true : Boolean(item.secure),
          sameSite: typeof item.sameSite === "string" ? item.sameSite : undefined,
        });
      }
      return out;
    }

    const cookiesField = (parsed as { cookies?: unknown }).cookies;
    if (Array.isArray(cookiesField)) {
      return parseCookieImport(JSON.stringify(cookiesField));
    }

    const mapObj: Record<string, unknown> =
      cookiesField && typeof cookiesField === "object"
        ? (cookiesField as Record<string, unknown>)
        : (parsed as Record<string, unknown>);
    const out: StoredCookie[] = [];
    for (const [name, value] of Object.entries(mapObj)) {
      if (typeof value !== "string" || !name) continue;
      out.push({
        name,
        value,
        domain: "muse.ai",
        path: "/",
        secure: true,
      });
    }
    return out;
  }

  // Try Netscape cookies.txt
  const netscapeOut: StoredCookie[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    let httpOnly = false;
    if (line.startsWith("#HttpOnly_")) {
      httpOnly = true;
      line = line.slice("#HttpOnly_".length);
    } else if (line.startsWith("#")) {
      continue;
    }
    const cols = line.split("\t");
    if (cols.length < 7) continue;
    const rawDomain = cols[0] ?? "";
    const cookiePath = cols[2] || "/";
    const secure = (cols[3] ?? "").toUpperCase() === "TRUE";
    const expiresNum = Number.parseInt(cols[4] ?? "", 10);
    const name = (cols[5] ?? "").trim();
    const value = (cols[6] ?? "").trim();
    if (!name || !isMuseAuthCookieDomain(rawDomain)) continue;
    netscapeOut.push({
      name,
      value,
      domain: normalizeDomain(rawDomain),
      path: cookiePath,
      expires: Number.isFinite(expiresNum) && expiresNum > 0 ? expiresNum : undefined,
      httpOnly,
      secure,
    });
  }
  if (netscapeOut.length > 0) {
    return netscapeOut;
  }

  // Raw Cookie header string (`a=b; c=d`)
  const stripped = trimmed.replace(/^cookie:\s*/i, "");
  const out: StoredCookie[] = [];
  for (const part of stripped.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (!name) continue;
    out.push({
      name,
      value,
      domain: "muse.ai",
      path: "/",
      secure: true,
    });
  }
  return out;
}
