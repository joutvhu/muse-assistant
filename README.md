# Muse Assistant

Connect your terminal and AI coding agents (Kiro, Claude Code, Cursor, Codex, etc.) directly to your personal **Meta Muse (`muse.ai`)** cloud AI agent — no open browser window required after signing in once.

Under the hood, `muse-assistant` speaks directly to your personal Muse VM gateway over `wss://hatch.metaaivm.com/v1/noise` using a self-contained TypeScript `Noise_XX_25519_AESGCM_SHA256` transport, Protobuf framing, and DPAPI/AES-256-GCM encrypted session cookies.

## What it can do

- **Delegate cloud browser & computer-use tasks:** Send natural-language tasks to your personal Muse VM (synchronously or `fireAndForget` in the background) and receive the genuine assistant reply while filtering out proactive pushes.
- **Auto-download generated media & attachments:** Extract image, video, and file URLs from Muse replies and save them straight to disk (`~/Pictures/muse`, `~/Videos/muse`, `~/Downloads/muse`, or a custom folder).
- **Manage persistent multi-thread conversations:** Work in the main chat or isolated side chats (`--new-thread`, local `--alias`), inspect history, and rename, pin, archive, unarchive, mark seen, or delete threads.
- **Access personal Muse context:** Browse your personalized **feed**, tracked **goals**, and **idea cards**, react to feed items, or execute an idea card directly into a session.
- **Handle human-in-the-loop sentinel approvals:** Inspect pending sentinel egress/action requests raised by Muse and approve or deny them from CLI or MCP.
- **Monitor & wake your VM:** Check authentication, VM health, unread counts, and live schema sync status, or wake a sleeping Muse VM on demand.

## When AI agents should use this MCP

Muse runs in the user's **remote Meta AI cloud VM**, separate from your local repository. An AI agent should choose `muse-assistant` MCP when a task requires Muse's cloud environment or personal workspace rather than local code tools:

| Use Muse MCP when you need to… | Recommended tool(s) |
| --- | --- |
| **Run cloud browser / computer-use workflows** (interact with live websites, web apps, or multi-step web tasks inside Muse's VM without blocking local work) | `muse_chat` (use `newThread: true` + `alias` to isolate; `fireAndForget: true` for long jobs) |
| **Research or create media/deliverables via Muse** and save outputs locally | `muse_chat` (`saveMedia: true` by default downloads returned files to disk) |
| **Continue or inspect Muse conversations** or poll progress on a background `fireAndForget` job | `muse_sessions` (list threads or read history), `muse_chat` (pass `session` ID/alias) |
| **Read the user's Muse workspace** (personalized daily feed, active goals, or idea cards) or run an idea card | `muse_feed` (`view: "feed" \| "goals" \| "ideas"`), `muse_manage_session` (`action: "execute_idea"`) |
| **Check or resolve sentinel human-in-the-loop approvals** when Muse pauses for permission | `muse_sessions` (`approvals: true`), then confirm with the user before `muse_manage_session` (`decide_approval`) |
| **Check VM availability or wake a sleeping VM** before/after a connection error | `muse_status`, `muse_wake` |

**When NOT to use Muse MCP:** Do not delegate local repository edits, local file reads, or local `git`/build/test commands to Muse — its cloud VM has no access to your local workspace. Keep local engineering tasks in your local agent tools and reserve Muse MCP for remote browser/VM tasks, personal Muse context, and media workflows.

## Quick start

Requires **Node.js 22 or newer** and Chrome or Edge for initial browser sign-in.

```powershell
npm install
npm run build
npm run local:publish
muse-assistant auth login
```

1. Sign in to `https://muse.ai/` in the Chrome/Edge window that opens.
2. Once Muse loads, **close that window** to finish cookie extraction (`cookies.enc.json`, AES-256-GCM encrypted with a DPAPI-wrapped master key on Windows).
3. Verify your connection:

```powershell
muse-assistant status
muse-assistant ask "Summarize today's tasks in three bullet points."
```

If you prefer importing cookies directly (JSON, Netscape `cookies.txt`, or `Cookie` header):

```powershell
muse-assistant auth import --file cookies.txt
```

## CLI commands

- `muse-assistant auth login|import|logout` — manage encrypted Muse session cookies
- `muse-assistant status` — check auth, VM ID/health, identity, session count, and unread count
- `muse-assistant wake` — wake a sleeping Muse VM
- `muse-assistant sync-schema` — sync gateway routes from the live `muse.ai` bundle
- `muse-assistant threads [--all]` — list persistent side chats
- `muse-assistant history [-s <idOrAlias>] [-l <n>]` — read main chat or side-chat history
- `muse-assistant ask "<prompt>" [-s <idOrAlias>] [--new-thread] [--alias <name>] [--no-wait]` — send work to Muse, wait for genuine reply (filtering proactive pushes), and auto-download media links
- `muse-assistant chat [-s <idOrAlias>]` — interactive multi-turn REPL
- `muse-assistant watch` — tail live NDJSON events (`chat.subscribe`)
- `muse-assistant session start|rename|pin|unpin|archive|unarchive|seen|delete` — manage side chats
- `muse-assistant feed [status|react]`, `goals [show]`, `ideas [show|exec]`, `approvals [decide]`
- `muse-assistant raw <method>` — advanced escape hatch for any route in the Muse route table
- `muse-assistant mcp` — run the stdio MCP server

## Connect an MCP client

```json
{
  "mcpServers": {
    "muse-assistant": {
      "command": "muse-assistant",
      "args": ["mcp"]
    }
  }
}
```

### MCP tools

| Tool | Purpose |
| --- | --- |
| `muse_status` | Auth state, VM ID/reachability/health, identity, session & unread counts, synced schema |
| `muse_wake` | Request VM wake-up when sleeping/unavailable |
| `muse_sessions` | Read-only: list side chats, read thread/main history, or list pending sentinel approvals |
| `muse_chat` | Send prompts to main chat or side chat, optionally start a new thread, wait or fire-and-forget, auto-download media |
| `muse_feed` | Read-only: read personalized feed, goals, or idea cards (and details) |
| `muse_manage_session` | Start/rename/pin/unpin/archive/unarchive/mark_seen sessions, decide approvals, execute idea cards |
| `muse_delete_session` | Permanently delete a side chat (`confirm: true` required) |

## Environment variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `MUSE_ASSISTANT_HOME` | `%LOCALAPPDATA%\muse-assistant` (Windows) / `~/.local/share/muse-assistant` | Store encrypted cookies, master key, device config, schema cache, and local session aliases |
| `MUSE_VM_ID` | Auto-discovered from `/api/session` | Override assigned VM ID |
| `MUSE_NODE_ID` | Random 16-hex ID persisted in `device.json` | Override client `node_id` |
| `MUSE_IMAGES_DIR` | `~/Pictures/muse` | Default directory for downloaded images |
| `MUSE_VIDEOS_DIR` | `~/Videos/muse` | Default directory for downloaded videos |
| `MUSE_DOWNLOADS_DIR` | `~/Downloads/muse` | Default directory for other downloaded files |
| `MUSE_NO_BROWSER_REFRESH` | Unset | Set to `1` to disable silent headless cookie refresh |
| `MUSE_ENABLE_RAW` | Unset | Set to `1` to opt in to gated `rawCall` API usage |
