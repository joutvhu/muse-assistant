import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  decodeNoiseTransportFrame,
  decodeServiceFrame,
  decodeServiceRequest,
  decodeServiceResponse,
  encodeNoiseTransportFrame,
  encodeServiceFrame,
  encodeServiceRequest,
  encodeServiceResponse,
  generateX25519Keypair,
  MuseGateway,
  NoiseXXSession,
  ResetCode,
  type RouteDefinition,
  ServiceType,
  type WebSocketLike,
} from "../dist/index.js";

test("NoiseXXSession completes 3-step handshake and bidirectional transport encryption", () => {
  const initiator = new NoiseXXSession({
    initiator: true,
    staticKeypair: generateX25519Keypair(),
  });
  const responderKeys = generateX25519Keypair();
  const responder = new NoiseXXSession({
    initiator: false,
    staticKeypair: responderKeys,
  });

  const m1 = initiator.writeMessage(Buffer.from("hello-1"));
  const p1 = responder.readMessage(m1);
  assert.equal(p1.toString("utf8"), "hello-1");

  const m2 = responder.writeMessage(Buffer.from("hello-2"));
  const p2 = initiator.readMessage(m2);
  assert.equal(p2.toString("utf8"), "hello-2");
  assert.deepEqual(initiator.remoteStaticPublicKey, responderKeys.publicKey);

  const m3 = initiator.writeMessage(Buffer.from("hello-3"));
  const p3 = responder.readMessage(m3);
  assert.equal(p3.toString("utf8"), "hello-3");

  assert.equal(initiator.handshakeFinished, true);
  assert.equal(responder.handshakeFinished, true);

  for (let i = 0; i < 5; i += 1) {
    const req = Buffer.from(`ping-${i}`);
    const ctReq = initiator.encrypt(req);
    assert.deepEqual(responder.decrypt(ctReq), req);

    const res = Buffer.from(`pong-${i}`);
    const ctRes = responder.encrypt(res);
    assert.deepEqual(initiator.decrypt(ctRes), res);
  }

  // Tampered ciphertext must fail GCM authentication
  const validCt = initiator.encrypt(Buffer.from("secret"));
  const tampered = Buffer.from(validCt);
  tampered[tampered.length - 1] ^= 0xff;
  assert.throws(() => responder.decrypt(tampered));
});

test("Protobuf codec round-trips NoiseTransportFrame (including negative int64 chunkId) and ServiceFrame variants", () => {
  const negativeChunkId = -1234567890123456789n;
  const reqFrame = encodeServiceFrame({
    streamId: 7,
    kind: "request",
    request: {
      verb: "POST",
      path: "/chat/stream?foo=bar",
      headers: [
        { key: "x-request-id", value: "req-1" },
        { key: "content-type", value: "application/json" },
      ],
      body: Buffer.from('{"hello":"muse"}'),
      endBody: true,
    },
  });

  const outerReq = encodeServiceRequest({
    service: ServiceType.SENTINEL,
    payload: reqFrame,
  });
  const ntfBytes = encodeNoiseTransportFrame({
    chunkId: negativeChunkId,
    chunkIndex: 0,
    totalChunks: 1,
    payload: outerReq,
  });

  const decodedNtf = decodeNoiseTransportFrame(ntfBytes);
  assert.equal(decodedNtf.chunkId, negativeChunkId);
  assert.equal(decodedNtf.chunkIndex, 0);
  assert.equal(decodedNtf.totalChunks, 1);

  const decodedSr = decodeServiceRequest(decodedNtf.payload!);
  assert.equal(decodedSr.service, ServiceType.SENTINEL);

  const decodedFrame = decodeServiceFrame(decodedSr.payload);
  assert.equal(decodedFrame.streamId, 7);
  assert.equal(decodedFrame.kind, "request");
  if (decodedFrame.kind === "request") {
    assert.equal(decodedFrame.request.verb, "POST");
    assert.equal(decodedFrame.request.path, "/chat/stream?foo=bar");
    assert.equal(decodedFrame.request.headers.length, 2);
    assert.equal(decodedFrame.request.body.toString("utf8"), '{"hello":"muse"}');
    assert.equal(decodedFrame.request.endBody, true);
  }

  const resetBytes = encodeServiceFrame({
    streamId: 9,
    kind: "reset",
    reset: { code: ResetCode.TIMEOUT, reason: "deadline exceeded" },
  });
  const decodedReset = decodeServiceFrame(resetBytes);
  assert.equal(decodedReset.kind, "reset");
  if (decodedReset.kind === "reset") {
    assert.equal(decodedReset.reset.code, ResetCode.TIMEOUT);
    assert.equal(decodedReset.reset.reason, "deadline exceeded");
  }
});

class MockNoiseServerSocket extends EventEmitter implements WebSocketLike {
  private readonly responder = new NoiseXXSession({ initiator: false });
  private handshakeStep = 0;
  private readonly onAppRequest: (streamId: number, verb: string, reqPath: string, body: Buffer) => void;

  constructor(onAppRequest: (streamId: number, verb: string, reqPath: string, body: Buffer) => void) {
    super();
    this.onAppRequest = onAppRequest;
    queueMicrotask(() => this.emit("open"));
  }

  sendServerEncrypted(servicePayload: Buffer, chunkId = 42n, chunkIndex = 0, totalChunks = 1): void {
    const ntf = encodeNoiseTransportFrame({
      chunkId,
      chunkIndex,
      totalChunks,
      payload: servicePayload,
    });
    const ct = this.responder.encrypt(ntf);
    this.emit("message", ct);
  }

  send(data: Buffer): void {
    if (this.handshakeStep === 0) {
      this.responder.readMessage(data);
      const msg2 = this.responder.writeMessage(Buffer.alloc(0));
      this.handshakeStep = 1;
      queueMicrotask(() => this.emit("message", msg2));
      return;
    }
    if (this.handshakeStep === 1) {
      this.responder.readMessage(data);
      this.handshakeStep = 2;
      return;
    }

    const pt = this.responder.decrypt(data);
    const ntf = decodeNoiseTransportFrame(pt);
    const sr = decodeServiceRequest(ntf.payload!);
    const sf = decodeServiceFrame(sr.payload);
    if (sf.kind === "request") {
      this.onAppRequest(sf.streamId, sf.request.verb, sf.request.path, sf.request.body);
    }
  }

  close(): void {
    this.emit("close", 1000, Buffer.alloc(0));
  }
}

test("MuseGateway completes Noise handshake, unary JSON call (with multi-chunk reassembly), NDJSON subscribe, openStreamAndAck, and requestPath", async () => {
  const routes = new Map<string, RouteDefinition>([
    ["sessions.list", { method: "sessions.list", http: "GET", path: "/api/session/list" }],
    ["chat.subscribe", { method: "chat.subscribe", http: "POST", path: "/chat/subscribe", streamMode: "subscription" }],
    ["chat.stream", { method: "chat.stream", http: "POST", path: "/chat/stream", streamMode: "subscription" }],
  ]);

  let serverSock!: MockNoiseServerSocket;
  const gw = await MuseGateway.connect({
    vmId: "vm-1",
    hatchToken: "tok-1",
    routes,
    webSocketFactory: () => {
      serverSock = new MockNoiseServerSocket((streamId, verb, reqPath, body) => {
        if (reqPath.startsWith("/api/session/list")) {
          assert.equal(verb, "GET");
          const respFrame = encodeServiceFrame({
            streamId,
            kind: "response",
            response: {
              status: 200,
              headers: [],
              body: Buffer.from('{"ok":true,"result":{"sessions":[{"session_id":"s1"}]}}'),
              endBody: true,
            },
          });
          const srBytes = encodeServiceResponse({ payload: respFrame });
          // Split across 2 NoiseTransportFrame chunks to exercise reassembly
          const half = Math.floor(srBytes.length / 2);
          serverSock.sendServerEncrypted(srBytes.subarray(0, half), 99n, 0, 2);
          serverSock.sendServerEncrypted(srBytes.subarray(half), 99n, 1, 2);
        } else if (reqPath === "/chat/subscribe") {
          const r1 = encodeServiceResponse({
            payload: encodeServiceFrame({
              streamId,
              kind: "response",
              response: { status: 200, headers: [], body: Buffer.from('{"seq":1}\n'), endBody: false },
            }),
          });
          const r2 = encodeServiceResponse({
            payload: encodeServiceFrame({
              streamId,
              kind: "body_chunk",
              bodyChunk: { data: Buffer.from('{"seq":2}\n'), endBody: true },
            }),
          });
          serverSock.sendServerEncrypted(r1);
          serverSock.sendServerEncrypted(r2);
        } else if (reqPath === "/chat/stream") {
          const parsed = JSON.parse(body.toString("utf8")) as { items?: Array<{ text?: string }> };
          if (parsed.items?.[0]?.text === "conflict") {
            serverSock.sendServerEncrypted(
              encodeServiceResponse({
                payload: encodeServiceFrame({
                  streamId,
                  kind: "response",
                  response: { status: 409, headers: [], body: Buffer.from('{"error":"busy"}'), endBody: true },
                }),
              }),
            );
            return;
          }
          serverSock.sendServerEncrypted(
            encodeServiceResponse({
              payload: encodeServiceFrame({
                streamId,
                kind: "response",
                response: { status: 200, headers: [], body: Buffer.alloc(0), endBody: false },
              }),
            }),
          );
          serverSock.sendServerEncrypted(
            encodeServiceResponse({
              payload: encodeServiceFrame({
                streamId,
                kind: "body_chunk",
                bodyChunk: { data: Buffer.from('{"channel":"main","message_id":"m1"}\n'), endBody: false },
              }),
            }),
          );
        } else if (reqPath === "/media/raw/workspace/img.png") {
          assert.equal(verb, "GET");
          serverSock.sendServerEncrypted(
            encodeServiceResponse({
              payload: encodeServiceFrame({
                streamId,
                kind: "response",
                response: {
                  status: 200,
                  headers: [{ key: "content-type", value: "image/png" }],
                  body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
                  endBody: true,
                },
              }),
            }),
          );
        }
      });
      return serverSock;
    },
  });

  try {
    const res = await gw.callJson<{ sessions: Array<{ session_id: string }> }>("sessions.list");
    assert.equal(res.sessions[0].session_id, "s1");

    const sub = await gw.subscribeJson<{ seq: number }>("chat.subscribe", {
      body: { capabilities: {} },
      maxRecords: 5,
      idleTimeoutMs: 500,
      overallTimeoutMs: 2000,
    });
    assert.deepEqual(
      sub.map((x) => x.seq),
      [1, 2],
    );

    const ack = await gw.openStreamAndAck("chat.stream", {
      body: { items: [{ type: "text", text: "ok" }] },
    });
    assert.equal(ack.status, 200);
    assert.match(ack.firstRecord?.toString("utf8") ?? "", /"message_id":"m1"/);

    await assert.rejects(
      () => gw.openStreamAndAck("chat.stream", { body: { items: [{ type: "text", text: "conflict" }] } }),
      /status=409/,
    );

    const mediaRes = await gw.requestPath("GET", "/media/raw/workspace/img.png");
    assert.equal(mediaRes.status, 200);
    assert.equal(mediaRes.headers[0]?.value, "image/png");
    assert.deepEqual(mediaRes.body, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  } finally {
    await gw.close();
  }
});
