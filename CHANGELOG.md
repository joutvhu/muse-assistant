# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-03

Initial public release of **Muse Assistant** (`muse-assistant`) — a browser-free CLI, TypeScript library, and MCP stdio server for interacting with personal Meta Muse (`muse.ai`) cloud agents.

### Added

- **Pure-TypeScript Noise-XX & Protobuf Transport:**
  - Self-contained `Noise_XX_25519_AESGCM_SHA256` encrypted WebSocket gateway client (`NoiseXX`) and protobuf wire codec without external runtime dependencies.
  - Automatic route schema synchronization (`SchemaRegistry`) from the live `muse.ai` web bundle with an offline baseline route map fallback.
  - Multi-process gateway lock and `impit`-backed HTTP client for REST endpoints and VM wake requests.
- **Authentication & Encrypted Session Storage:**
  - Interactive one-time browser login (`auth login`) supporting Google Chrome and Microsoft Edge via CDP, capturing session cookies cleanly after sign-in.
  - Cookie import (`auth import`) from JSON files, Netscape `cookies.txt`, inline `Cookie` headers, or stdin, plus background cookie refresh (`MUSE_NO_BROWSER_REFRESH=1` to disable).
  - Encrypted local storage for session cookies, device identity, and thread aliases under `MUSE_ASSISTANT_HOME` (`%LOCALAPPDATA%\muse-assistant` on Windows, `~/.local/share/muse-assistant` on Unix).
- **CLI (`muse-assistant`):**
  - Account & connection commands: `auth login`, `auth import`, `auth logout`, `status`, `wake`, and `sync-schema`.
  - Chat & thread commands: `ask` (with `--new-thread`, `--title`, `--alias`, `--no-wait`, `--no-save-media`, `-o/--output-dir`), interactive `chat` REPL, `threads` (with `--all` for archived chats), `history` (`-s`, `-l`, `--raw`), `watch` (NDJSON live event tailing), and `session` (`start`, `rename`, `pin`, `unpin`, `archive`, `unarchive`, `seen`, `delete`).
  - Workspace commands: `feed` (`-l/--limit`, `status`, `react`), `goals` (`-l/--limit`, `show`), `ideas` (`-l/--limit`, `show`, `exec`), and `approvals` (`decide approve|deny`).
  - Opt-in `raw` gateway escape hatch (`MUSE_ENABLE_RAW=1`) and `mcp` stdio entrypoint.
- **MCP Server (`muse-assistant mcp`):**
  - Compact 7-tool surface with read-only, non-destructive, and destructive annotations:
    - Read-only: `muse_status`, `muse_sessions` (threads, history, and pending approvals), `muse_feed` (feed, goals, and idea cards with `limit` and `id` detail support).
    - Non-destructive mutations: `muse_wake`, `muse_chat` (with progress notifications, heartbeat updates, and `"main"` session resolution), `muse_manage_session` (thread lifecycle, approval decisions, idea execution).
    - Destructive: `muse_delete_session` (requires `confirm: true`).
  - Concise MCP response formatting and summarized gateway health metadata.
- **Automatic Media Extraction & Download:**
  - Automatically extracts and downloads generated images, videos, and attachments from replies into `MUSE_IMAGES_DIR` (`~/Pictures/muse`), `MUSE_VIDEOS_DIR` (`~/Videos/muse`), `MUSE_DOWNLOADS_DIR` (`~/Downloads/muse`), or a custom output directory, reporting download errors in `mediaErrors`.
- **Packaging, Testing & CI/CD:**
  - Single unified `dist/index.js` bundle built with `esbuild` for CLI, MCP server, and library exports.
  - Self-contained test suite (`tests/*.test.ts`) covering Noise-XX/protobuf transport, authentication/protocol handling, CLI, and MCP server behavior.
  - GitHub Actions workflows for cross-platform CI (`ubuntu-latest` and `windows-latest` on Node.js 22 and 24) and automated npm publishing on GitHub releases.

[0.1.1]: https://github.com/joutvhu/muse-assistant/releases/tag/v0.1.1
