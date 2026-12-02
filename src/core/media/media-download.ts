import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  getDownloadsDir,
  getImagesDir,
  getVideosDir,
} from "../config/paths.js";
import { BrowserHttpClient } from "../transport/http-client.js";

export interface DownloadedMediaItem {
  url: string;
  filePath: string;
  mimeType: string;
  bytes: number;
  kind: "image" | "video" | "audio" | "file";
}

function classifyMime(mimeType: string, url: string): DownloadedMediaItem["kind"] {
  const m = mimeType.toLowerCase();
  const u = url.toLowerCase();
  if (m.startsWith("image/") || /\.(png|jpe?g|webp|gif)(\?|$)/.test(u)) {
    return "image";
  }
  if (m.startsWith("video/") || /\.(mp4|webm|mov)(\?|$)/.test(u)) {
    return "video";
  }
  if (m.startsWith("audio/") || /\.(mp3|m4a|wav|ogg)(\?|$)/.test(u)) {
    return "audio";
  }
  return "file";
}

function inferExtension(mimeType: string, url: string): string {
  try {
    const pathname = new URL(url).pathname;
    const ext = path.extname(pathname).toLowerCase();
    if (ext && ext.length <= 6) return ext;
  } catch {
    // ignore URL parse error
  }
  const m = mimeType.toLowerCase();
  if (m.includes("image/png")) return ".png";
  if (m.includes("image/jpeg") || m.includes("image/jpg")) return ".jpg";
  if (m.includes("image/webp")) return ".webp";
  if (m.includes("image/gif")) return ".gif";
  if (m.includes("video/mp4")) return ".mp4";
  if (m.includes("video/webm")) return ".webm";
  if (m.includes("audio/mpeg")) return ".mp3";
  if (m.includes("audio/wav")) return ".wav";
  if (m.includes("application/pdf")) return ".pdf";
  return ".bin";
}

function defaultDirForKind(kind: DownloadedMediaItem["kind"]): string {
  if (kind === "image") return getImagesDir();
  if (kind === "video") return getVideosDir();
  return getDownloadsDir();
}

export function extractMediaUrlsFromTextAndPayload(
  text: string,
  raw?: unknown,
): string[] {
  const urls = new Set<string>();
  const urlRe = /https?:\/\/[^\s"'<>)\]]+/gi;

  for (const m of text.matchAll(urlRe)) {
    const cleaned = m[0].replace(/[.,;:!?]+$/, "");
    if (
      /\.(png|jpe?g|webp|gif|mp4|webm|mov|mp3|wav|pdf)(\?|$)/i.test(cleaned) ||
      /muse\.ai\/|metaaivm\.com\/|fbcdn\.net\/|fbsbx\.com\/|artifact|media|download/i.test(
        cleaned,
      )
    ) {
      urls.add(cleaned);
    }
  }

  const walk = (node: unknown, depth = 0) => {
    if (depth > 6 || !node) return;
    if (typeof node === "string") {
      if (/^https?:\/\//i.test(node)) {
        for (const m of node.matchAll(urlRe)) {
          const cleaned = m[0].replace(/[.,;:!?]+$/, "");
          if (
            /\.(png|jpe?g|webp|gif|mp4|webm|mov|mp3|wav|pdf)(\?|$)/i.test(cleaned) ||
            /fbcdn|fbsbx|artifact|media|download|muse\.ai|metaaivm/i.test(cleaned)
          ) {
            urls.add(cleaned);
          }
        }
      }
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (typeof node === "object") {
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        if (/url|href|src|media|artifact|attachment/i.test(k) || typeof v === "object") {
          walk(v, depth + 1);
        }
      }
    }
  };
  walk(raw);
  return [...urls];
}

export async function downloadMuseMediaUrl(
  http: BrowserHttpClient,
  url: string,
  options: { outputDir?: string; outputPath?: string } = {},
): Promise<DownloadedMediaItem> {
  const res = await http.request(url, {
    method: "GET",
    timeoutMs: 120_000,
  });
  if (!res.ok) {
    res.dispose();
    throw new Error(`Failed to download media (${res.status}): ${url}`);
  }
  const bytes = Buffer.from(await res.bytes());
  const mimeType = res.headers.get("content-type") || "application/octet-stream";
  const kind = classifyMime(mimeType, url);
  const ext = inferExtension(mimeType, url);

  let destPath = options.outputPath;
  if (!destPath) {
    const dir = options.outputDir ?? defaultDirForKind(kind);
    fs.mkdirSync(dir, { recursive: true });
    let base = `muse-${kind}`;
    try {
      const name = decodeURIComponent(
        new URL(url).pathname.split("/").pop() || "",
      );
      if (name && name.length <= 64) {
        base = name.replace(/[^a-zA-Z0-9._-]/g, "_");
      }
    } catch {
      // keep default
    }
    if (!path.extname(base)) base += ext;
    const stamp = `${Date.now().toString(36)}-${crypto.randomBytes(2).toString("hex")}`;
    destPath = path.join(dir, `${stamp}-${base}`);
  } else {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
  }

  fs.writeFileSync(destPath, bytes);
  return {
    url,
    filePath: destPath,
    mimeType,
    bytes: bytes.length,
    kind,
  };
}
