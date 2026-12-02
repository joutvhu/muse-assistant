import { BrowserHttpClient } from "../transport/http-client.js";

export const MUSE_ORIGIN = "https://muse.ai";

export class AuthRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthRequiredError";
  }
}

export class GatewayError extends Error {
  constructor(
    public readonly status: number,
    public readonly payload: string,
    message?: string,
  ) {
    super(message ?? `Muse gateway error (status=${status}): ${payload}`);
    this.name = "GatewayError";
  }
}

export class VMUnavailableError extends GatewayError {
  constructor(message = "Muse VM resolution is temporarily unavailable.") {
    super(-1, message, message);
    this.name = "VMUnavailableError";
  }
}

export class ProtocolDriftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolDriftError";
  }
}

export interface MuseSessionInfo {
  vmId: string;
  raw: Record<string, unknown>;
}

export interface MuseAuthCheckResult {
  accessToken: string;
  viewerId?: string;
}

export async function fetchSessionInfo(
  http: BrowserHttpClient,
): Promise<MuseSessionInfo> {
  const res = await http.request(`${MUSE_ORIGIN}/api/session`, {
    method: "GET",
    headers: {
      accept: "application/json",
    },
    timeoutMs: 20_000,
  });
  const text = await res.text();

  if (res.status === 401 || res.status === 403) {
    throw new AuthRequiredError(
      `Muse /api/session returned ${res.status} (cookies expired? Run \`muse-assistant auth login\`).`,
    );
  }
  if (res.status < 200 || res.status >= 300) {
    throw new GatewayError(res.status, text.slice(0, 200));
  }

  let info: Record<string, unknown>;
  try {
    info = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new AuthRequiredError(
      `Muse /api/session returned non-JSON (${text.slice(0, 80)}).`,
    );
  }

  const issue = info.vm_resolution_issue as { kind?: string } | undefined;
  if (info.status === "unavailable" && issue?.kind === "retryable") {
    throw new VMUnavailableError();
  }
  if (typeof info.vm_id !== "string" || !info.vm_id) {
    throw new GatewayError(res.status, "Muse /api/session did not include vm_id.");
  }

  return {
    vmId: info.vm_id,
    raw: info,
  };
}

export async function fetchAccessToken(
  http: BrowserHttpClient,
): Promise<MuseAuthCheckResult> {
  const res = await http.request(`${MUSE_ORIGIN}/api/auth/check`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
    },
    body: "",
    timeoutMs: 20_000,
  });
  const text = await res.text();

  if (res.status === 401 || res.status === 403) {
    throw new AuthRequiredError(
      `Muse /api/auth/check returned ${res.status} (cookies expired? Run \`muse-assistant auth login\`).`,
    );
  }
  if (res.status < 200 || res.status >= 300) {
    throw new AuthRequiredError(
      `Muse /api/auth/check failed (${res.status}): ${text.slice(0, 120)}`,
    );
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new AuthRequiredError(
      `Muse /api/auth/check returned non-JSON (${text.slice(0, 80)}).`,
    );
  }

  if (typeof parsed.access_token !== "string" || !parsed.access_token) {
    throw new AuthRequiredError(
      "Muse /api/auth/check response missing access_token (cookies expired?).",
    );
  }

  return {
    accessToken: parsed.access_token,
    viewerId:
      typeof parsed.viewer_id === "string" ? parsed.viewer_id : undefined,
  };
}

export async function fetchHatchToken(
  http: BrowserHttpClient,
  accessToken: string,
  vmId: string,
): Promise<string> {
  const res = await http.request(`${MUSE_ORIGIN}/api/hatch/token`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({
      vmAddress: `wss://${vmId}.metaaivm.com/`,
      vmName: vmId,
    }),
    timeoutMs: 20_000,
  });
  const text = await res.text();

  if (res.status === 401 || res.status === 403) {
    throw new AuthRequiredError(
      `Muse /api/hatch/token returned ${res.status}: ${text.slice(0, 160)}`,
    );
  }
  if (res.status < 200 || res.status >= 300) {
    throw new GatewayError(res.status, text.slice(0, 160));
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new GatewayError(res.status, `Non-JSON hatch/token response: ${text.slice(0, 80)}`);
  }

  if (typeof parsed.token !== "string" || !parsed.token) {
    throw new GatewayError(res.status, "Muse /api/hatch/token did not include token.");
  }
  return parsed.token;
}

export async function wakeMuseVm(
  http: BrowserHttpClient,
  accessToken: string,
  vmId: string,
): Promise<{ status: number; body: unknown }> {
  const res = await http.request(`${MUSE_ORIGIN}/api/hatch/vm/wake`, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/json",
      authorization: `Bearer ${accessToken}`,
    },
    body: JSON.stringify({ vm_id: vmId, retry_count: 0 }),
    timeoutMs: 15_000,
  });
  const text = await res.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }
  return { status: res.status, body };
}
