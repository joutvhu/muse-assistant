import fs from "node:fs";
import path from "node:path";
import { getSessionsStorePath } from "../config/paths.js";
import { withFileLock } from "../transport/lock.js";

export interface LocalSessionRecord {
  sessionId: string;
  alias?: string;
  title?: string;
  lastSeq?: number;
  turnCount: number;
  createdAt: string;
  updatedAt: string;
}

interface SessionsFile {
  v: 1;
  sessions: Record<string, LocalSessionRecord>;
}

export class LocalSessionStore {
  constructor(
    private readonly filePath = getSessionsStorePath(),
    private readonly lockName = "sessions-store",
  ) {}

  private readRaw(): SessionsFile {
    if (!fs.existsSync(this.filePath)) {
      return { v: 1, sessions: {} };
    }
    try {
      const parsed = JSON.parse(
        fs.readFileSync(this.filePath, "utf8"),
      ) as SessionsFile;
      if (parsed && parsed.sessions && typeof parsed.sessions === "object") {
        return parsed;
      }
    } catch {
      // fall through to empty
    }
    return { v: 1, sessions: {} };
  }

  private writeRaw(data: SessionsFile): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  list(): LocalSessionRecord[] {
    const raw = this.readRaw();
    return Object.values(raw.sessions).sort((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    );
  }

  get(idOrAlias: string): LocalSessionRecord | undefined {
    const raw = this.readRaw();
    if (raw.sessions[idOrAlias]) return raw.sessions[idOrAlias];
    return Object.values(raw.sessions).find(
      (s) => s.alias && s.alias.toLowerCase() === idOrAlias.toLowerCase(),
    );
  }

  resolveSessionId(idOrAlias: string): string {
    const local = this.get(idOrAlias);
    return local ? local.sessionId : idOrAlias;
  }

  async recordInteraction(input: {
    sessionId: string;
    alias?: string;
    title?: string;
    lastSeq?: number;
  }): Promise<LocalSessionRecord> {
    return withFileLock(this.lockName, async () => {
      const data = this.readRaw();
      const now = new Date().toISOString();
      const existing = data.sessions[input.sessionId];

      if (input.alias) {
        for (const rec of Object.values(data.sessions)) {
          if (
            rec.sessionId !== input.sessionId &&
            rec.alias?.toLowerCase() === input.alias.toLowerCase()
          ) {
            delete rec.alias;
          }
        }
      }

      const next: LocalSessionRecord = {
        sessionId: input.sessionId,
        alias: input.alias ?? existing?.alias,
        title: input.title ?? existing?.title,
        lastSeq: input.lastSeq ?? existing?.lastSeq,
        turnCount: (existing?.turnCount ?? 0) + 1,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      data.sessions[input.sessionId] = next;
      this.writeRaw(data);
      return next;
    });
  }

  async updateMetadata(
    sessionId: string,
    patch: { title?: string; alias?: string },
  ): Promise<LocalSessionRecord | null> {
    return withFileLock(this.lockName, async () => {
      const data = this.readRaw();
      const existing = data.sessions[sessionId];
      if (!existing) return null;
      if (patch.title !== undefined) existing.title = patch.title;
      if (patch.alias !== undefined) existing.alias = patch.alias;
      existing.updatedAt = new Date().toISOString();
      this.writeRaw(data);
      return existing;
    });
  }

  async remove(sessionId: string): Promise<boolean> {
    return withFileLock(this.lockName, async () => {
      const data = this.readRaw();
      if (!data.sessions[sessionId]) return false;
      delete data.sessions[sessionId];
      this.writeRaw(data);
      return true;
    });
  }
}
