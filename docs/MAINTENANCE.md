# Muse Assistant — Architecture & Protocol Maintenance Guide

## 1. Architecture

```text
Unified Entrypoint: src/index.ts -> dist/index.js (bin: `muse-assistant`)
  ├── Library exports
  ├── CLI (`src/cli/index.ts`)
  └── MCP stdio server (`muse-assistant mcp` -> `src/mcp/server.ts`, `src/mcp/format.ts`)
  │
  ▼
MuseAssistantClient (`src/core/client.ts`)
  ├── Auth & Security (`src/core/auth/`):
  │     ├── cookie-store.ts  — AES-256-GCM encrypted `cookies.enc.json`; DPAPI-wrapped `master.key` on Windows
  │     ├── cdp-browser.ts   — 2-phase clean Chrome/Edge login + silent headless refresh (`hatch_sess`)
  │     └── muse-auth.ts     — `GET /api/session`, `POST /api/auth/check`, `POST /api/hatch/token`, `POST /api/hatch/vm/wake`
  ├── Transport (`src/core/transport/`):
  │     ├── http-client.ts   — `Impit` (`browser: "chrome"`) with `muse.ai` Origin/Referer/Sec-Fetch-* headers
  │     ├── noise-xx.ts      — Pure-TS `Noise_XX_25519_AESGCM_SHA256` using Node `node:crypto`
  │     ├── protobuf-codec.ts — Pure-TS wire codec for `NoiseTransportFrame`, `ServiceRequest`, `ServiceResponse`, `ServiceFrame`
  │     ├── gateway.ts       — Single-receiver WebSocket (`wss://hatch.metaaivm.com/v1/noise`) multiplexing streams by `streamId`
  │     └── lock.ts          — Cross-process advisory locks
  ├── Protocol & SchemaSync (`src/core/protocol/`):
  │     ├── routes-baseline.ts — 258 baseline Muse gateway methods
  │     ├── schema-sync.ts     — `SchemaRegistry` keyed by Vercel `data-dpl-id` + Next.js chunk route extractor
  │     └── muse-api.ts        — Typed calls, `isGenuineAssistantReply`, and secret redaction
  ├── Media & Sessions:
  │     ├── media-download.ts  — URL extraction and download to `~/Pictures/muse`, `~/Videos/muse`, `~/Downloads/muse`
  │     └── local-store.ts     — Local session aliases under `sessions-store.lock`
```

## 2. Protocol Invariants

- **Noise AESGCM Nonce Endianness:** Noise `AESGCM` uses 4 zero bytes followed by 64-bit **big-endian** nonce counter `n` (`nonce.writeBigUInt64BE(n, 4)`). Never change this to little-endian.
- **Single-Receiver Stream Registration:** In `MuseGateway.request()` and `subscribeRaw()`, allocate `streamId` and register `streamConsumers.set(sid, ...)` **synchronously before** calling `open()`/`sendEnvelope()`, preventing early response races.
- **Genuine Reply Detection:** `chat.history` includes proactive pushes with non-empty `reply_to_message_id`. `isGenuineAssistantReply` requires `event_name === "message.assistant"`, `seq > baselineSeq`, empty `reply_to_message_id`, and `display_text_ready !== false`.
- **Token Lifecycle:** Never persist `access_token` or `hatch_token` to disk; fetch them dynamically per gateway session using `hatch_sess`.

## 3. Protocol Drift & Diagnostics

- Run `npm run probe:bundle` to compare live `https://muse.ai/` Next.js chunks against `BASELINE_ROUTES`.
- Run `npm run probe:live` (after `auth login` or `auth import`) to verify the 5-layer live pipeline in an isolated `tmp/dev-probe/live-home/` directory.
- Run `npm run probe:cdp` to capture redacted network events when adding support for new Muse endpoints (such as native file upload endpoints or new media attachment shapes).
