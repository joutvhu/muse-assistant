# Repository Guidelines for AI Agents

## Architecture Invariants

- **Single unified entrypoint:** Keep `src/index.ts` -> `dist/index.js` as the sole entrypoint for library exports, the CLI (`muse-assistant`), and the MCP stdio server (`muse-assistant mcp`). Do not split CLI and MCP into separate binaries.
- **Version source of truth:** Never hardcode version strings in `src/cli/index.ts` or `src/mcp/server.ts`; always use `getPackageVersion()` from `src/core/config/paths.ts`.
- **External tests only:** Put all tests in `tests/*.test.ts` (never under `src/`), import from `../dist/index.js`, and keep tests self-contained without hard dependencies on external sibling repositories.
- **Self-contained pure-TypeScript Noise & Protobuf transport:** Keep `Noise_XX_25519_AESGCM_SHA256` (`src/core/transport/noise-xx.ts`), the protobuf wire codec (`src/core/transport/protobuf-codec.ts`), and the baseline route map (`src/core/protocol/routes-baseline.ts`) self-contained inside `src/` so `dist/` needs no external `.bin` or Python runtime.

## MCP Design Rules

- **Compact 7-tool surface:** Expose only `muse_status`, `muse_wake`, `muse_sessions`, `muse_chat`, `muse_feed`, `muse_manage_session`, and `muse_delete_session`.
- **Read-only vs Mutating vs Destructive separation:** Keep `muse_status`, `muse_sessions`, and `muse_feed` strictly `readOnlyHint: true`; keep non-destructive mutations in `muse_wake`, `muse_chat`, and `muse_manage_session`; isolate permanent deletion in `muse_delete_session` (`destructiveHint: true`, requiring `confirm: true`).
- **Media downloads inside `muse_chat`:** Keep automatic media URL extraction and downloading inside `muse_chat` (`saveMedia !== false`) rather than adding a separate download MCP tool.
- **Automatic schema sync & gated raw calls:** Keep `SchemaRegistry` sync inside `MuseAssistantClient` / CLI `sync-schema`, and keep `raw` escape-hatch calls on CLI/library (opt-in via `MUSE_ENABLE_RAW=1` when gated).

## Build, Verification & Packaging

- **Verify changes:** Run `npm test` (builds `dist/`, typechecks `tsconfig.test.json`, runs `node --test tests/*.test.ts`) and `npx tsc --noEmit`.
- **Local global install:** Run `npm run local:publish` (`scripts/publish-local.mjs`). On Windows, if running `muse-assistant` MCP processes lock `impit-node.*.node` (`EBUSY`/`EPERM`), close the MCP client/IDE before re-running.
- **Protocol maintenance & diagnostics:** Read `docs/MAINTENANCE.md` before modifying Noise transport, protobuf framing, `muse-auth`, `schema-sync`, or `muse-api`. Keep all `scripts/dev-probe/` outputs (`npm run probe:bundle`, `probe:live`, `probe:cdp`) strictly under `tmp/dev-probe/` with secrets redacted.
