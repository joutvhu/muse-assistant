import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { withFileLock } from "../transport/lock.js";
import { getDeviceConfigPath } from "./paths.js";

export interface DeviceConfig {
  nodeId: string;
  vmId?: string;
  enableRaw?: boolean;
}

export class DeviceConfigStore {
  constructor(private readonly filePath = getDeviceConfigPath()) {}

  load(): DeviceConfig {
    let parsed: Partial<DeviceConfig> = {};
    if (fs.existsSync(this.filePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<DeviceConfig>;
        if (raw && typeof raw === "object") {
          parsed = raw;
        }
      } catch {
        // ignore corrupt device config and regenerate nodeId
      }
    }

    const envNodeId = process.env.MUSE_NODE_ID?.trim();
    const envVmId = process.env.MUSE_VM_ID?.trim();

    let nodeId = envNodeId || (typeof parsed.nodeId === "string" ? parsed.nodeId.trim() : "");
    let changed = false;
    if (!nodeId) {
      nodeId = crypto.randomBytes(8).toString("hex");
      changed = true;
    }

    const cfg: DeviceConfig = {
      nodeId,
      ...(envVmId || parsed.vmId ? { vmId: envVmId || parsed.vmId } : {}),
      ...(typeof parsed.enableRaw === "boolean" ? { enableRaw: parsed.enableRaw } : {}),
    };

    if (changed) {
      this.saveSync(cfg);
    }

    return cfg;
  }

  private saveSync(cfg: DeviceConfig): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, this.filePath);
  }

  async setVmId(vmId: string): Promise<void> {
    await withFileLock("device-config", async () => {
      const current = this.load();
      if (current.vmId === vmId) return;
      this.saveSync({ ...current, vmId });
    });
  }
}
