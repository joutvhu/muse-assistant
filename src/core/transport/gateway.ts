import crypto from "node:crypto";
import WebSocket from "ws";
import { GatewayError } from "../auth/muse-auth.js";
import { getDefaultBrowserProfile } from "../config/paths.js";
import { RouteDefinition } from "../protocol/routes-baseline.js";
import { NoiseXXSession } from "./noise-xx.js";
import {
  decodeNoiseTransportFrame,
  decodeServiceFrame,
  decodeServiceResponse,
  encodeNoiseTransportFrame,
  encodeServiceFrame,
  encodeServiceRequest,
  Header,
  ServiceFrame,
  ServiceType,
} from "./protobuf-codec.js";

export const MUSE_GATEWAY_HOST = "hatch.metaaivm.com";

const SERVICE_ID_MAP: Record<string, ServiceType> = {
  daemon: ServiceType.DAEMON,
  sentinel: ServiceType.SENTINEL,
  vault: ServiceType.VAULT,
  authd: ServiceType.AUTHD,
};

export interface GatewayCallOptions {
  pathParams?: Record<string, string | number>;
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  timeoutMs?: number;
}

export interface GatewaySubscribeOptions extends GatewayCallOptions {
  maxRecords?: number;
  idleTimeoutMs?: number;
  overallTimeoutMs?: number;
}

export interface GatewayConnectOptions {
  vmId: string;
  hatchToken: string;
  routes: Map<string, RouteDefinition>;
  gatewayHost?: string;
  connectTimeoutMs?: number;
  webSocketFactory?: (url: string, headers: Record<string, string>) => WebSocketLike;
}

export interface WebSocketLike {
  on(event: "open", listener: () => void): unknown;
  on(event: "message", listener: (data: Buffer | ArrayBuffer | Buffer[]) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
  off?(event: "message", listener: (data: Buffer | ArrayBuffer | Buffer[]) => void): unknown;
  off?(event: "error", listener: (err: Error) => void): unknown;
  off?(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
  send(data: Buffer): void;
  close(): void;
}

function toBuffer(data: Buffer | ArrayBuffer | Buffer[]): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

interface PendingChunkBuffer {
  total: number;
  parts: (Buffer | undefined)[];
  received: number;
}

export class MuseGateway {
  private readonly ws: WebSocketLike;
  private readonly noise: NoiseXXSession;
  private readonly routes: Map<string, RouteDefinition>;
  private nextStreamId = 1;
  private sendChain: Promise<void> = Promise.resolve();
  private closed = false;
  private closeError: Error | null = null;
  private readonly streamConsumers = new Map<
    number,
    {
      onFrame: (sf: ServiceFrame) => void;
      onError: (err: Error) => void;
    }
  >();
  private readonly chunkAssembly = new Map<string, PendingChunkBuffer>();

  private constructor(
    ws: WebSocketLike,
    noise: NoiseXXSession,
    routes: Map<string, RouteDefinition>,
    public readonly vmId: string,
  ) {
    this.ws = ws;
    this.noise = noise;
    this.routes = routes;
  }

  static async connect(options: GatewayConnectOptions): Promise<MuseGateway> {
    const host = options.gatewayHost ?? MUSE_GATEWAY_HOST;
    const url = `wss://${host}/v1/noise?vm_id=${encodeURIComponent(options.vmId)}&auth_token=${encodeURIComponent(options.hatchToken)}`;
    const profile = getDefaultBrowserProfile();
    const headers = {
      "User-Agent": profile.userAgent,
      Origin: "https://muse.ai",
    };

    const ws: WebSocketLike = options.webSocketFactory
      ? options.webSocketFactory(url, headers)
      : new WebSocket(url, { headers });

    const connectTimeoutMs = options.connectTimeoutMs ?? 20_000;

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        reject(new GatewayError(-1, `Timed out connecting to Muse Noise gateway (${connectTimeoutMs}ms)`));
      }, connectTimeoutMs);

      const onOpen = () => {
        clearTimeout(timer);
        resolve();
      };
      const onError = (err: Error) => {
        clearTimeout(timer);
        reject(new GatewayError(-1, `Muse WebSocket error: ${err.message}`));
      };
      const onClose = (code: number, reason: Buffer) => {
        clearTimeout(timer);
        reject(
          new GatewayError(
            -1,
            `Muse WebSocket closed before open (code=${code}, reason=${reason.toString("utf8")})`,
          ),
        );
      };

      ws.on("open", onOpen);
      ws.on("error", onError);
      ws.on("close", onClose);
    });

    const noise = new NoiseXXSession({ initiator: true });
    const gateway = new MuseGateway(ws, noise, options.routes, options.vmId);

    // Perform 3-step Noise_XX_25519_AESGCM_SHA256 handshake
    await gateway.performHandshake(connectTimeoutMs);
    gateway.attachTransportListeners();
    return gateway;
  }

  private async performHandshake(timeoutMs: number): Promise<void> {
    const msg1 = this.noise.writeMessage(Buffer.alloc(0));
    this.ws.send(msg1);

    const msg2 = await new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new GatewayError(-1, "Timed out waiting for Noise XX msg2"));
      }, timeoutMs);

      const onMessage = (raw: Buffer | ArrayBuffer | Buffer[]) => {
        clearTimeout(timer);
        this.ws.off?.("message", onMessage);
        this.ws.off?.("error", onError);
        this.ws.off?.("close", onClose);
        resolve(toBuffer(raw));
      };
      const onError = (err: Error) => {
        clearTimeout(timer);
        reject(new GatewayError(-1, `Noise handshake WS error: ${err.message}`));
      };
      const onClose = (code: number, reason: Buffer) => {
        clearTimeout(timer);
        reject(
          new GatewayError(
            -1,
            `Noise handshake WS closed (code=${code}, reason=${reason.toString("utf8")})`,
          ),
        );
      };

      this.ws.on("message", onMessage);
      this.ws.on("error", onError);
      this.ws.on("close", onClose);
    });

    this.noise.readMessage(msg2);
    const msg3 = this.noise.writeMessage(Buffer.alloc(0));
    this.ws.send(msg3);

    if (!this.noise.handshakeFinished) {
      throw new GatewayError(-1, "Noise XX handshake failed to complete");
    }
  }

  private attachTransportListeners(): void {
    this.ws.on("message", (raw) => {
      if (this.closed) return;
      try {
        const pt = this.noise.decrypt(toBuffer(raw));
        const ntf = decodeNoiseTransportFrame(pt);
        let servicePayload = ntf.payload ?? Buffer.alloc(0);

        const total = ntf.totalChunks ?? 1;
        const idx = ntf.chunkIndex ?? 0;
        if (total > 1 && ntf.chunkId !== undefined) {
          const key = ntf.chunkId.toString();
          let acc = this.chunkAssembly.get(key);
          if (!acc) {
            acc = { total, parts: new Array(total), received: 0 };
            this.chunkAssembly.set(key, acc);
          }
          if (idx >= 0 && idx < total && acc.parts[idx] === undefined) {
            acc.parts[idx] = servicePayload;
            acc.received += 1;
          }
          if (acc.received < acc.total) {
            return;
          }
          this.chunkAssembly.delete(key);
          servicePayload = Buffer.concat(
            acc.parts.map((p) => p ?? Buffer.alloc(0)),
          );
        }

        const sr = decodeServiceResponse(servicePayload);
        const sf = decodeServiceFrame(sr.payload);
        const consumer = this.streamConsumers.get(sf.streamId);
        consumer?.onFrame(sf);
      } catch (err) {
        const gwErr =
          err instanceof Error
            ? new GatewayError(-1, `Noise frame decode/decrypt error: ${err.message}`)
            : new GatewayError(-1, "Noise frame decode/decrypt error");
        this.failAllConsumers(gwErr);
      }
    });

    this.ws.on("error", (err) => {
      this.failAllConsumers(new GatewayError(-1, `Gateway socket error: ${err.message}`));
    });

    this.ws.on("close", (code, reason) => {
      if (!this.closed) {
        this.closed = true;
        this.failAllConsumers(
          new GatewayError(
            -1,
            `Gateway socket closed unexpectedly (code=${code}, reason=${reason.toString("utf8")})`,
          ),
        );
      }
    });
  }

  private failAllConsumers(err: Error): void {
    this.closeError = err;
    for (const [sid, consumer] of this.streamConsumers.entries()) {
      this.streamConsumers.delete(sid);
      consumer.onError(err);
    }
  }

  private sendEnvelope(serviceId: ServiceType, frameBytes: Buffer): Promise<void> {
    if (this.closed) {
      return Promise.reject(
        this.closeError ?? new GatewayError(-1, "Gateway is closed"),
      );
    }
    const outer = encodeServiceRequest({
      service: serviceId,
      payload: frameBytes,
    });
    const chunkId = crypto.randomBytes(8).readBigInt64LE(0);
    const ntf = encodeNoiseTransportFrame({
      chunkId,
      chunkIndex: 0,
      totalChunks: 1,
      payload: outer,
    });

    const task = this.sendChain.then(() => {
      if (this.closed) {
        throw this.closeError ?? new GatewayError(-1, "Gateway is closed");
      }
      const encrypted = this.noise.encrypt(ntf);
      this.ws.send(encrypted);
    });
    this.sendChain = task.catch(() => {});
    return task;
  }

  private resolveRoute(method: string): RouteDefinition {
    const route = this.routes.get(method);
    if (!route) {
      throw new GatewayError(-1, `Unknown Muse route: ${method}`);
    }
    return route;
  }

  async open(
    method: string,
    options: GatewayCallOptions = {},
    preallocatedStreamId?: number,
  ): Promise<number> {
    const route = this.resolveRoute(method);
    return this.openPath(
      route.http,
      route.path,
      { ...options, service: route.service },
      preallocatedStreamId,
    );
  }

  private async openPath(
    verb: RouteDefinition["http"],
    pathTemplate: string,
    options: GatewayCallOptions & { service?: RouteDefinition["service"] } = {},
    preallocatedStreamId?: number,
  ): Promise<number> {
    let reqPath = pathTemplate;
    for (const [k, v] of Object.entries(options.pathParams ?? {})) {
      reqPath = reqPath.replace(`{${k}}`, encodeURIComponent(String(v)));
    }
    if (options.query) {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== null) {
          sp.append(k, String(v));
        }
      }
      const qs = sp.toString();
      if (qs) {
        reqPath += (reqPath.includes("?") ? "&" : "?") + qs;
      }
    }

    let rawBody: Buffer;
    if (options.body === undefined || options.body === null) {
      rawBody = Buffer.alloc(0);
    } else if (Buffer.isBuffer(options.body)) {
      rawBody = options.body;
    } else if (options.body instanceof Uint8Array) {
      rawBody = Buffer.from(options.body);
    } else {
      rawBody = Buffer.from(JSON.stringify(options.body), "utf8");
    }

    const headers: Array<{ key: string; value: string }> = [
      { key: "x-request-id", value: crypto.randomUUID() },
    ];
    if (rawBody.length > 0) {
      headers.push({ key: "content-type", value: "application/json" });
    }

    const sid = preallocatedStreamId ?? this.nextStreamId++;
    const frame = encodeServiceFrame({
      streamId: sid,
      kind: "request",
      request: {
        verb,
        path: reqPath,
        headers,
        body: rawBody,
        endBody: true,
      },
    });
    const serviceId = SERVICE_ID_MAP[options.service ?? "daemon"] ?? ServiceType.DAEMON;
    await this.sendEnvelope(serviceId, frame);
    return sid;
  }

  async requestPath(
    verb: RouteDefinition["http"],
    reqPath: string,
    options: GatewayCallOptions & { service?: RouteDefinition["service"] } = {},
  ): Promise<{ status: number; headers: Header[]; body: Buffer }> {
    let query = options.query;
    let body = options.body;
    if (
      verb === "GET" &&
      body !== undefined &&
      body !== null &&
      query === undefined &&
      typeof body === "object" &&
      !Buffer.isBuffer(body)
    ) {
      query = body as Record<string, string | number | boolean | undefined | null>;
      body = undefined;
    }

    const timeoutMs = options.timeoutMs ?? 30_000;
    const sid = this.nextStreamId++;

    return new Promise((resolve, reject) => {
      let status: number | null = null;
      let headers: Header[] = [];
      const chunks: Buffer[] = [];
      let settled = false;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.streamConsumers.delete(sid);
        if (err) {
          reject(err);
          return;
        }
        const payload = Buffer.concat(chunks);
        if (status === null) {
          reject(new Error(`No response status for ${verb} ${reqPath}`));
          return;
        }
        if (status < 200 || status >= 300) {
          reject(
            new GatewayError(
              status,
              payload.subarray(0, 500).toString("utf8"),
            ),
          );
          return;
        }
        resolve({ status, headers, body: payload });
      };

      const timer = setTimeout(() => {
        finish(new Error(`Timeout waiting for ${verb} ${reqPath} after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      this.streamConsumers.set(sid, {
        onError: (err) => finish(err),
        onFrame: (sf) => {
          if (sf.kind === "response") {
            status = sf.response.status;
            headers = sf.response.headers;
            if (sf.response.body.length > 0) chunks.push(sf.response.body);
            if (sf.response.endBody) finish();
          } else if (sf.kind === "body_chunk") {
            if (sf.bodyChunk.data.length > 0) chunks.push(sf.bodyChunk.data);
            if (sf.bodyChunk.endBody) finish();
          } else if (sf.kind === "reset") {
            finish(
              new GatewayError(
                -1,
                `Stream reset ${sf.reset.code}: ${sf.reset.reason}`,
              ),
            );
          }
        },
      });

      this.openPath(
        verb,
        reqPath,
        {
          service: options.service,
          pathParams: options.pathParams,
          body,
          query,
        },
        sid,
      ).catch((err) => finish(err instanceof Error ? err : new Error(String(err))));
    });
  }

  async openStreamAndAck(
    method: string,
    options: GatewayCallOptions & { ackTimeoutMs?: number } = {},
  ): Promise<{ streamId: number; status: number; firstRecord?: Buffer }> {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const ackTimeoutMs = options.ackTimeoutMs ?? 3_000;
    const sid = this.nextStreamId++;

    return new Promise((resolve, reject) => {
      let status: number | null = null;
      let buf: Buffer = Buffer.alloc(0);
      let settled = false;
      let ackTimer: NodeJS.Timeout | undefined;

      const cleanup = () => {
        clearTimeout(responseTimer);
        if (ackTimer) clearTimeout(ackTimer);
        this.streamConsumers.delete(sid);
      };

      const finishError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const finishOk = (firstRecord?: Buffer) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({
          streamId: sid,
          status: status ?? 200,
          ...(firstRecord && firstRecord.length > 0 ? { firstRecord } : {}),
        });
      };

      const tryExtractFirstRecord = (): Buffer | undefined => {
        const nl = buf.indexOf(0x0a);
        if (nl !== -1) {
          const line = buf.subarray(0, nl).toString("utf8").trim();
          if (line) return Buffer.from(line, "utf8");
        }
        return undefined;
      };

      const responseTimer = setTimeout(() => {
        finishError(new Error(`Timeout waiting for ${method} ack after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof responseTimer.unref === "function") responseTimer.unref();

      const armAckTimer = (ms: number, onTimeout: () => void) => {
        if (ackTimer) clearTimeout(ackTimer);
        ackTimer = setTimeout(onTimeout, ms);
        if (typeof ackTimer.unref === "function") ackTimer.unref();
      };

      this.streamConsumers.set(sid, {
        onError: (err) => finishError(err),
        onFrame: (sf) => {
          if (sf.kind === "response") {
            status = sf.response.status;
            clearTimeout(responseTimer);
            if (sf.response.body.length > 0) {
              buf = Buffer.concat([buf, sf.response.body]);
            }
            if (status < 200 || status >= 300) {
              if (sf.response.endBody) {
                finishError(new GatewayError(status, buf.subarray(0, 500).toString("utf8")));
              } else {
                armAckTimer(1_000, () => {
                  finishError(new GatewayError(status!, buf.subarray(0, 500).toString("utf8")));
                });
              }
              return;
            }
            const first = tryExtractFirstRecord();
            if (first) {
              finishOk(first);
              return;
            }
            if (sf.response.endBody) {
              const trimmed = buf.toString("utf8").trim();
              finishOk(trimmed ? Buffer.from(trimmed, "utf8") : undefined);
              return;
            }
            armAckTimer(ackTimeoutMs, () => {
              const trimmed = buf.toString("utf8").trim();
              finishOk(trimmed ? Buffer.from(trimmed, "utf8") : undefined);
            });
          } else if (sf.kind === "body_chunk") {
            if (sf.bodyChunk.data.length > 0) {
              buf = Buffer.concat([buf, sf.bodyChunk.data]);
            }
            if (status !== null && (status < 200 || status >= 300)) {
              if (sf.bodyChunk.endBody) {
                finishError(new GatewayError(status, buf.subarray(0, 500).toString("utf8")));
              }
              return;
            }
            if (status !== null) {
              const first = tryExtractFirstRecord();
              if (first) {
                finishOk(first);
                return;
              }
              if (sf.bodyChunk.endBody) {
                const trimmed = buf.toString("utf8").trim();
                finishOk(trimmed ? Buffer.from(trimmed, "utf8") : undefined);
              }
            }
          } else if (sf.kind === "reset") {
            if (status !== null && status >= 200 && status < 300) {
              const trimmed = buf.toString("utf8").trim();
              finishOk(trimmed ? Buffer.from(trimmed, "utf8") : undefined);
            } else {
              finishError(
                new GatewayError(
                  -1,
                  `Stream reset ${sf.reset.code}: ${sf.reset.reason}`,
                ),
              );
            }
          }
        },
      });

      this.open(method, options, sid).catch((err) =>
        finishError(err instanceof Error ? err : new Error(String(err))),
      );
    });
  }

  async request(method: string, options: GatewayCallOptions = {}): Promise<Buffer> {
    const route = this.resolveRoute(method);
    let query = options.query;
    let body = options.body;
    if (
      route.http === "GET" &&
      body !== undefined &&
      body !== null &&
      query === undefined &&
      typeof body === "object" &&
      !Buffer.isBuffer(body)
    ) {
      query = body as Record<string, string | number | boolean | undefined | null>;
      body = undefined;
    }

    const timeoutMs = options.timeoutMs ?? 30_000;
    const sid = this.nextStreamId++;

    return new Promise<Buffer>((resolve, reject) => {
      let status: number | null = null;
      const chunks: Buffer[] = [];
      let settled = false;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.streamConsumers.delete(sid);
        if (err) {
          reject(err);
          return;
        }
        const payload = Buffer.concat(chunks);
        if (status === null) {
          reject(new Error(`No response status for ${method}`));
          return;
        }
        if (status < 200 || status >= 300) {
          reject(
            new GatewayError(
              status,
              payload.subarray(0, 500).toString("utf8"),
            ),
          );
          return;
        }
        resolve(payload);
      };

      const timer = setTimeout(() => {
        finish(new Error(`Timeout waiting for ${method} after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof timer.unref === "function") timer.unref();

      this.streamConsumers.set(sid, {
        onError: (err) => finish(err),
        onFrame: (sf) => {
          if (sf.kind === "response") {
            status = sf.response.status;
            if (sf.response.body.length > 0) chunks.push(sf.response.body);
            if (sf.response.endBody) finish();
          } else if (sf.kind === "body_chunk") {
            if (sf.bodyChunk.data.length > 0) chunks.push(sf.bodyChunk.data);
            if (sf.bodyChunk.endBody) finish();
          } else if (sf.kind === "reset") {
            finish(
              new GatewayError(
                -1,
                `Stream reset ${sf.reset.code}: ${sf.reset.reason}`,
              ),
            );
          }
        },
      });

      this.open(method, { pathParams: options.pathParams, body, query }, sid).catch(
        (err) => finish(err instanceof Error ? err : new Error(String(err))),
      );
    });
  }

  async callJson<T = Record<string, unknown>>(
    method: string,
    options: GatewayCallOptions = {},
  ): Promise<T> {
    const raw = await this.request(method, options);
    const text = raw.toString("utf8");
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : {};
    } catch {
      throw new GatewayError(
        -1,
        `Non-JSON response for ${method}: ${text.slice(0, 200)}`,
      );
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      (parsed as { ok?: unknown }).ok === false
    ) {
      throw new GatewayError(
        -1,
        `API error for ${method}: ${JSON.stringify((parsed as { error?: unknown }).error)}`,
      );
    }
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      "result" in parsed
    ) {
      return (parsed as { result: T }).result;
    }
    return parsed as T;
  }

  async subscribeRaw(
    method: string,
    options: GatewaySubscribeOptions = {},
  ): Promise<Buffer[]> {
    const maxRecords = options.maxRecords ?? 100;
    const idleTimeoutMs = options.idleTimeoutMs ?? 10_000;
    const overallTimeoutMs = options.overallTimeoutMs ?? 120_000;

    const records: Buffer[] = [];
    let buf: Buffer = Buffer.alloc(0);
    const sid = this.nextStreamId++;

    return new Promise<Buffer[]>((resolve, reject) => {
      let settled = false;
      let idleTimer: NodeJS.Timeout | undefined;

      const cleanup = () => {
        clearTimeout(overallTimer);
        if (idleTimer) clearTimeout(idleTimer);
        this.streamConsumers.delete(sid);
      };

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) {
          reject(err);
          return;
        }
        const tail = buf.toString("utf8").trim();
        if (tail && records.length < maxRecords) {
          records.push(Buffer.from(tail, "utf8"));
        }
        resolve(records);
      };

      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => finish(), idleTimeoutMs);
        if (typeof idleTimer.unref === "function") idleTimer.unref();
      };

      const overallTimer = setTimeout(() => finish(), overallTimeoutMs);
      if (typeof overallTimer.unref === "function") overallTimer.unref();
      resetIdle();

      const drainLines = () => {
        let nl = buf.indexOf(0x0a);
        while (nl !== -1) {
          const line = buf.subarray(0, nl);
          buf = buf.subarray(nl + 1);
          if (line.toString("utf8").trim()) {
            records.push(Buffer.from(line));
            if (records.length >= maxRecords) {
              finish();
              return;
            }
          }
          nl = buf.indexOf(0x0a);
        }
      };

      this.streamConsumers.set(sid, {
        onError: (err) => finish(err),
        onFrame: (sf) => {
          resetIdle();
          if (sf.kind === "response") {
            if (sf.response.body.length > 0) {
              buf = Buffer.concat([buf, sf.response.body]);
              drainLines();
            }
            if (sf.response.endBody && buf.length === 0) finish();
          } else if (sf.kind === "body_chunk") {
            if (sf.bodyChunk.data.length > 0) {
              buf = Buffer.concat([buf, sf.bodyChunk.data]);
              drainLines();
            }
            if (sf.bodyChunk.endBody) finish();
          } else if (sf.kind === "reset") {
            finish();
          }
        },
      });

      this.open(method, options, sid).catch((err) =>
        finish(err instanceof Error ? err : new Error(String(err))),
      );
    });
  }

  async subscribeJson<T = Record<string, unknown>>(
    method: string,
    options: GatewaySubscribeOptions = {},
  ): Promise<T[]> {
    const rawLines = await this.subscribeRaw(method, options);
    const out: T[] = [];
    for (const line of rawLines) {
      try {
        out.push(JSON.parse(line.toString("utf8")) as T);
      } catch {
        // skip malformed ndjson record
      }
    }
    return out;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.streamConsumers.clear();
    try {
      this.ws.close();
    } catch {
      // ignore
    }
  }
}
