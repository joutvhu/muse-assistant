import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const ROOT_DIR = path.resolve(__dirname, "..", "..");
export const TMP_PROBE_DIR = path.join(ROOT_DIR, "tmp", "dev-probe");
export const REPORTS_DIR = path.join(TMP_PROBE_DIR, "reports");
export const CAPTURES_DIR = path.join(TMP_PROBE_DIR, "captures");
export const LIVE_HOME_DIR = path.join(TMP_PROBE_DIR, "live-home");

export function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
  return dirPath;
}

export function makeTimestampSlug() {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

export function writeJsonUtf8(filePath, data) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), "utf8");
  return filePath;
}
