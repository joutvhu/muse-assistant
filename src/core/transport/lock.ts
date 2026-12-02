import fs from "node:fs";
import path from "node:path";
import { getLockDir } from "../config/paths.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Acquires an exclusive advisory lock file for cross-process coordination
 * (e.g. cookie store writes, browser refresh, and session store updates).
 */
export async function withFileLock<T>(
  lockName: string,
  fn: () => Promise<T>,
  options: { timeoutMs?: number; staleMs?: number } = {},
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  const staleMs = options.staleMs ?? 60_000;
  const lockDir = getLockDir();
  fs.mkdirSync(lockDir, { recursive: true });
  const lockFile = path.join(lockDir, `${lockName}.lock`);
  const deadline = Date.now() + timeoutMs;

  while (true) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      try {
        fs.writeSync(
          fd,
          JSON.stringify({ pid: process.pid, acquiredAt: Date.now() }),
        );
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw err;

      try {
        const stat = fs.statSync(lockFile);
        if (Date.now() - stat.mtimeMs > staleMs) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        continue;
      }

      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for lock "${lockName}" (${lockFile})`);
      }
      await sleep(50 + Math.floor(Math.random() * 50));
    }
  }

  try {
    return await fn();
  } finally {
    try {
      fs.unlinkSync(lockFile);
    } catch {
      // ignore if already removed
    }
  }
}
