/**
 * Minimal pure-TypeScript Protobuf wire codec for Muse's Noise transport
 * descriptors (`ingress_rev_proxy.proto` and `hatch.noise.proto`).
 */

export enum ServiceType {
  DAEMON = 0,
  SENTINEL = 1,
  VAULT = 2,
  AUTHD = 3,
}

export enum ResetCode {
  CODE_UNSPECIFIED = 0,
  CANCELLED = 1,
  TIMEOUT = 2,
  PROTOCOL_ERROR = 3,
  REFUSED_STREAM = 4,
  INTERNAL_ERROR = 5,
  SERVICE_UNAVAILABLE = 6,
}

export interface Header {
  key: string;
  value: string;
}

export interface ApplicationRequest {
  verb: string;
  path: string;
  headers: Header[];
  body: Buffer;
  endBody: boolean;
}

export interface ApplicationResponse {
  status: number;
  headers: Header[];
  body: Buffer;
  endBody: boolean;
}

export interface BodyChunk {
  data: Buffer;
  endBody: boolean;
}

export interface ResetFrame {
  code: ResetCode;
  reason: string;
}

export type ServiceFrameKind =
  | { kind: "request"; request: ApplicationRequest }
  | { kind: "response"; response: ApplicationResponse }
  | { kind: "body_chunk"; bodyChunk: BodyChunk }
  | { kind: "reset"; reset: ResetFrame }
  | { kind: "none" };

export type ServiceFrame = { streamId: number } & ServiceFrameKind;

export interface NoiseTransportFrame {
  chunkId?: bigint;
  chunkIndex?: number;
  totalChunks?: number;
  payload?: Buffer;
}

export interface ServiceRequest {
  service: ServiceType;
  payload: Buffer;
}

export interface ServiceResponse {
  payload: Buffer;
}

// --- low-level wire primitives ---

class Writer {
  private parts: Buffer[] = [];

  varint(value: number | bigint): void {
    let v = typeof value === "bigint" ? BigInt.asUintN(64, value) : BigInt.asUintN(64, BigInt(value));
    const bytes: number[] = [];
    while (v >= 0x80n) {
      bytes.push(Number(v & 0x7fn) | 0x80);
      v >>= 7n;
    }
    bytes.push(Number(v));
    this.parts.push(Buffer.from(bytes));
  }

  tag(fieldNumber: number, wireType: 0 | 2): void {
    this.varint((fieldNumber << 3) | wireType);
  }

  bytesField(fieldNumber: number, data: Buffer): void {
    this.tag(fieldNumber, 2);
    this.varint(data.length);
    if (data.length > 0) this.parts.push(data);
  }

  stringField(fieldNumber: number, text: string): void {
    this.bytesField(fieldNumber, Buffer.from(text, "utf8"));
  }

  boolField(fieldNumber: number, value: boolean): void {
    this.tag(fieldNumber, 0);
    this.varint(value ? 1 : 0);
  }

  int64Field(fieldNumber: number, value: number | bigint): void {
    this.tag(fieldNumber, 0);
    this.varint(value);
  }

  uint32Field(fieldNumber: number, value: number): void {
    this.tag(fieldNumber, 0);
    this.varint(value >>> 0);
  }

  finish(): Buffer {
    return Buffer.concat(this.parts);
  }
}

function readVarint(buf: Buffer, pos: number): [bigint, number] {
  let result = 0n;
  let shift = 0n;
  while (pos < buf.length) {
    const b = buf[pos++];
    result |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return [result, pos];
    }
    shift += 7n;
    if (shift > 63n) {
      throw new Error("Protobuf varint overflow");
    }
  }
  throw new Error("Truncated protobuf varint");
}

function skipField(buf: Buffer, pos: number, wireType: number): number {
  switch (wireType) {
    case 0: {
      const [, next] = readVarint(buf, pos);
      return next;
    }
    case 1:
      return pos + 8;
    case 2: {
      const [len, next] = readVarint(buf, pos);
      return next + Number(len);
    }
    case 5:
      return pos + 4;
    default:
      throw new Error(`Unsupported protobuf wire type: ${wireType}`);
  }
}

function toSignedInt64(u: bigint): bigint {
  return BigInt.asIntN(64, u);
}

function toSignedInt32(u: bigint): number {
  return Number(BigInt.asIntN(32, u));
}

// --- encoders ---

export function encodeHeader(h: Header): Buffer {
  const w = new Writer();
  if (h.key) w.stringField(1, h.key);
  if (h.value) w.stringField(2, h.value);
  return w.finish();
}

export function encodeApplicationRequest(req: ApplicationRequest): Buffer {
  const w = new Writer();
  if (req.verb) w.stringField(1, req.verb);
  if (req.path) w.stringField(2, req.path);
  for (const h of req.headers) {
    w.bytesField(3, encodeHeader(h));
  }
  if (req.body.length > 0) w.bytesField(4, req.body);
  if (req.endBody) w.boolField(5, true);
  return w.finish();
}

export function encodeApplicationResponse(res: ApplicationResponse): Buffer {
  const w = new Writer();
  if (res.status !== 0) w.int64Field(1, res.status);
  for (const h of res.headers) {
    w.bytesField(2, encodeHeader(h));
  }
  if (res.body.length > 0) w.bytesField(3, res.body);
  if (res.endBody) w.boolField(4, true);
  return w.finish();
}

export function encodeBodyChunk(chunk: BodyChunk): Buffer {
  const w = new Writer();
  if (chunk.data.length > 0) w.bytesField(1, chunk.data);
  if (chunk.endBody) w.boolField(2, true);
  return w.finish();
}

export function encodeResetFrame(reset: ResetFrame): Buffer {
  const w = new Writer();
  if (reset.code !== 0) w.uint32Field(1, reset.code);
  if (reset.reason) w.stringField(2, reset.reason);
  return w.finish();
}

export function encodeServiceFrame(frame: ServiceFrame): Buffer {
  const w = new Writer();
  if (frame.streamId !== 0) w.int64Field(1, frame.streamId);
  if (frame.kind === "request") {
    w.bytesField(2, encodeApplicationRequest(frame.request));
  } else if (frame.kind === "response") {
    w.bytesField(3, encodeApplicationResponse(frame.response));
  } else if (frame.kind === "body_chunk") {
    w.bytesField(4, encodeBodyChunk(frame.bodyChunk));
  } else if (frame.kind === "reset") {
    w.bytesField(5, encodeResetFrame(frame.reset));
  }
  return w.finish();
}

export function encodeServiceRequest(req: ServiceRequest): Buffer {
  const w = new Writer();
  if (req.service !== 0) w.uint32Field(1, req.service);
  if (req.payload.length > 0) w.bytesField(2, req.payload);
  return w.finish();
}

export function encodeServiceResponse(res: ServiceResponse): Buffer {
  const w = new Writer();
  if (res.payload.length > 0) w.bytesField(1, res.payload);
  return w.finish();
}

export function encodeNoiseTransportFrame(frame: NoiseTransportFrame): Buffer {
  const w = new Writer();
  if (frame.chunkId !== undefined) w.int64Field(1, frame.chunkId);
  if (frame.chunkIndex !== undefined) w.uint32Field(2, frame.chunkIndex);
  if (frame.totalChunks !== undefined) w.uint32Field(3, frame.totalChunks);
  if (frame.payload !== undefined) w.bytesField(4, frame.payload);
  return w.finish();
}

// --- decoders ---

export function decodeHeader(buf: Buffer): Header {
  let key = "";
  let value = "";
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (fn === 1 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      key = buf.subarray(p2, p2 + Number(len)).toString("utf8");
      pos = p2 + Number(len);
    } else if (fn === 2 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      value = buf.subarray(p2, p2 + Number(len)).toString("utf8");
      pos = p2 + Number(len);
    } else {
      pos = skipField(buf, pos, wt);
    }
  }
  return { key, value };
}

export function decodeApplicationRequest(buf: Buffer): ApplicationRequest {
  let verb = "";
  let reqPath = "";
  const headers: Header[] = [];
  let body: Buffer = Buffer.alloc(0);
  let endBody = false;
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (fn === 1 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      verb = buf.subarray(p2, p2 + Number(len)).toString("utf8");
      pos = p2 + Number(len);
    } else if (fn === 2 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      reqPath = buf.subarray(p2, p2 + Number(len)).toString("utf8");
      pos = p2 + Number(len);
    } else if (fn === 3 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      headers.push(decodeHeader(buf.subarray(p2, p2 + Number(len))));
      pos = p2 + Number(len);
    } else if (fn === 4 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      body = Buffer.from(buf.subarray(p2, p2 + Number(len)));
      pos = p2 + Number(len);
    } else if (fn === 5 && wt === 0) {
      const [v, p2] = readVarint(buf, pos);
      endBody = v !== 0n;
      pos = p2;
    } else {
      pos = skipField(buf, pos, wt);
    }
  }
  return { verb, path: reqPath, headers, body, endBody };
}

export function decodeApplicationResponse(buf: Buffer): ApplicationResponse {
  let status = 0;
  const headers: Header[] = [];
  let body: Buffer = Buffer.alloc(0);
  let endBody = false;
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (fn === 1 && wt === 0) {
      const [v, p2] = readVarint(buf, pos);
      status = toSignedInt32(v);
      pos = p2;
    } else if (fn === 2 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      headers.push(decodeHeader(buf.subarray(p2, p2 + Number(len))));
      pos = p2 + Number(len);
    } else if (fn === 3 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      body = Buffer.from(buf.subarray(p2, p2 + Number(len)));
      pos = p2 + Number(len);
    } else if (fn === 4 && wt === 0) {
      const [v, p2] = readVarint(buf, pos);
      endBody = v !== 0n;
      pos = p2;
    } else {
      pos = skipField(buf, pos, wt);
    }
  }
  return { status, headers, body, endBody };
}

export function decodeBodyChunk(buf: Buffer): BodyChunk {
  let data: Buffer = Buffer.alloc(0);
  let endBody = false;
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (fn === 1 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      data = Buffer.from(buf.subarray(p2, p2 + Number(len)));
      pos = p2 + Number(len);
    } else if (fn === 2 && wt === 0) {
      const [v, p2] = readVarint(buf, pos);
      endBody = v !== 0n;
      pos = p2;
    } else {
      pos = skipField(buf, pos, wt);
    }
  }
  return { data, endBody };
}

export function decodeResetFrame(buf: Buffer): ResetFrame {
  let code = ResetCode.CODE_UNSPECIFIED;
  let reason = "";
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (fn === 1 && wt === 0) {
      const [v, p2] = readVarint(buf, pos);
      code = Number(v) as ResetCode;
      pos = p2;
    } else if (fn === 2 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      reason = buf.subarray(p2, p2 + Number(len)).toString("utf8");
      pos = p2 + Number(len);
    } else {
      pos = skipField(buf, pos, wt);
    }
  }
  return { code, reason };
}

export function decodeServiceFrame(buf: Buffer): ServiceFrame {
  let streamId = 0;
  let kindObj: ServiceFrameKind = { kind: "none" };
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (fn === 1 && wt === 0) {
      const [v, p2] = readVarint(buf, pos);
      streamId = Number(toSignedInt64(v));
      pos = p2;
    } else if (fn === 2 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      kindObj = { kind: "request", request: decodeApplicationRequest(buf.subarray(p2, p2 + Number(len))) };
      pos = p2 + Number(len);
    } else if (fn === 3 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      kindObj = { kind: "response", response: decodeApplicationResponse(buf.subarray(p2, p2 + Number(len))) };
      pos = p2 + Number(len);
    } else if (fn === 4 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      kindObj = { kind: "body_chunk", bodyChunk: decodeBodyChunk(buf.subarray(p2, p2 + Number(len))) };
      pos = p2 + Number(len);
    } else if (fn === 5 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      kindObj = { kind: "reset", reset: decodeResetFrame(buf.subarray(p2, p2 + Number(len))) };
      pos = p2 + Number(len);
    } else {
      pos = skipField(buf, pos, wt);
    }
  }
  return { streamId, ...kindObj };
}

export function decodeServiceRequest(buf: Buffer): ServiceRequest {
  let service = ServiceType.DAEMON;
  let payload: Buffer = Buffer.alloc(0);
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (fn === 1 && wt === 0) {
      const [v, p2] = readVarint(buf, pos);
      service = Number(v) as ServiceType;
      pos = p2;
    } else if (fn === 2 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      payload = Buffer.from(buf.subarray(p2, p2 + Number(len)));
      pos = p2 + Number(len);
    } else {
      pos = skipField(buf, pos, wt);
    }
  }
  return { service, payload };
}

export function decodeServiceResponse(buf: Buffer): ServiceResponse {
  let payload: Buffer = Buffer.alloc(0);
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (fn === 1 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      payload = Buffer.from(buf.subarray(p2, p2 + Number(len)));
      pos = p2 + Number(len);
    } else {
      pos = skipField(buf, pos, wt);
    }
  }
  return { payload };
}

export function decodeNoiseTransportFrame(buf: Buffer): NoiseTransportFrame {
  const out: NoiseTransportFrame = {};
  let pos = 0;
  while (pos < buf.length) {
    const [tag, p1] = readVarint(buf, pos);
    pos = p1;
    const fn = Number(tag >> 3n);
    const wt = Number(tag & 7n);
    if (fn === 1 && wt === 0) {
      const [v, p2] = readVarint(buf, pos);
      out.chunkId = toSignedInt64(v);
      pos = p2;
    } else if (fn === 2 && wt === 0) {
      const [v, p2] = readVarint(buf, pos);
      out.chunkIndex = Number(v);
      pos = p2;
    } else if (fn === 3 && wt === 0) {
      const [v, p2] = readVarint(buf, pos);
      out.totalChunks = Number(v);
      pos = p2;
    } else if (fn === 4 && wt === 2) {
      const [len, p2] = readVarint(buf, pos);
      out.payload = Buffer.from(buf.subarray(p2, p2 + Number(len)));
      pos = p2 + Number(len);
    } else {
      pos = skipField(buf, pos, wt);
    }
  }
  return out;
}
