import { Command } from "commander";
import fs from "node:fs";
import { stdin as input, stdout as output } from "node:process";
import readline from "node:readline/promises";
import { MuseAssistantClient } from "../core/client.js";
import { getPackageVersion } from "../core/config/paths.js";
import { startMcpStdioServer } from "../mcp/server.js";

function printOutput(data: unknown, asJson?: boolean, humanFn?: () => void): void {
  if (asJson || !humanFn) {
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  humanFn();
}

function parsePositiveInt(raw: string | undefined, name: string): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${name} "${raw}". Expected a positive integer.`);
  }
  const n = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`Invalid ${name} "${raw}". Expected a positive integer.`);
  }
  return n;
}

export function createCliProgram(): Command {
  const program = new Command();

  program
    .name("muse-assistant")
    .description(
      "Browser-free CLI and MCP server for Meta Muse (muse.ai): Noise-XX gateway, chat, threads, feed, goals, ideas, and approvals",
    )
    .version(getPackageVersion());

  // --- auth ---
  const authCmd = program
    .command("auth")
    .description("Manage Muse session authentication");

  authCmd
    .command("login")
    .description("Open Chrome/Edge cleanly to sign in to muse.ai, then capture cookies")
    .option("-b, --browser <type>", "auto | chrome | edge", "auto")
    .option("--timeout <ms>", "Login timeout in ms", "300000")
    .option("--json", "Output JSON")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      const summary = await client.login({
        browser: opts.browser,
        timeoutMs: parsePositiveInt(opts.timeout, "--timeout") ?? 300_000,
        onStatus: (msg) => {
          if (!opts.json) console.error(msg);
        },
      });
      printOutput(summary, opts.json, () => {
        console.log(`Authenticated! Stored ${summary.totalCookies} cookies.`);
        if (summary.missingRecommended.length > 0) {
          console.log(
            `Warning: missing recommended cookies: ${summary.missingRecommended.join(", ")}`,
          );
        }
      });
    });

  authCmd
    .command("import")
    .description("Import cookies from a JSON/Netscape file, Cookie header, or stdin")
    .option("-f, --file <path>", "Path to cookie JSON or Netscape cookies.txt file")
    .option("-c, --cookie <header>", "Inline Cookie header or JSON string")
    .option("--json", "Output JSON")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      let raw = "";
      if (opts.file) {
        raw = fs.readFileSync(opts.file, "utf8");
      } else if (opts.cookie) {
        raw = opts.cookie;
      } else {
        const chunks: Buffer[] = [];
        for await (const chunk of process.stdin) {
          chunks.push(Buffer.from(chunk));
        }
        raw = Buffer.concat(chunks).toString("utf8");
      }
      const summary = client.importCookies(raw);
      printOutput(summary, opts.json, () => {
        console.log(
          `Imported cookies. Total stored: ${summary.totalCookies} (hatch_sess=${summary.hasHatchSess})`,
        );
      });
    });

  authCmd
    .command("logout")
    .description("Clear saved Muse cookies and optionally browser profile / local sessions")
    .option("--keep-profile", "Keep browser-profile/ directory")
    .option("--sessions", "Also remove local session aliases")
    .option("--all", "Remove cookies, browser-profile, and local sessions")
    .option("--json", "Output JSON")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      const res = client.logout({
        keepProfile: Boolean(opts.keepProfile),
        sessions: Boolean(opts.sessions),
        all: Boolean(opts.all),
      });
      printOutput(res, opts.json, () => {
        console.log(
          `Cleared cookies=${res.clearedCookies}, profile=${res.clearedBrowserProfile}, sessions=${res.clearedSessions}`,
        );
      });
    });

  // --- status / wake / sync-schema ---
  program
    .command("status")
    .description("Check Muse authentication, VM reachability, identity, and schema state")
    .option("--json", "Output JSON")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      const st = await client.status();
      printOutput(st, opts.json, () => {
        console.log(`Data dir:       ${st.dataDir}`);
        console.log(`Node ID:        ${st.nodeId}`);
        console.log(`VM ID:          ${st.vmId ?? "(unknown)"}`);
        console.log(`Authenticated:  ${st.authenticated}`);
        console.log(
          `Schema:         ${st.schema.buildLabel} (${st.schema.source}, ${st.schema.routeCount} routes)`,
        );
        if (st.gateway) {
          console.log(`Sessions:       ${st.gateway.sessionCount ?? "?"}`);
          console.log(`Unread:         ${st.gateway.unreadCount ?? "?"}`);
        }
        if (st.error) {
          console.log(`Error:          ${st.error}`);
        }
      });
      if (!st.authenticated) process.exitCode = 1;
    });

  program
    .command("wake")
    .description("Request a wake-up for your Muse VM")
    .option("--json", "Output JSON")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      const res = await client.wake();
      printOutput(res, opts.json, () => {
        console.log(`Wake requested for VM ${res.vmId}: HTTP ${res.status}`);
      });
    });

  program
    .command("sync-schema")
    .description("Sync Muse route table from the live muse.ai web bundle")
    .option("--json", "Output JSON")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      const schema = await client.syncSchema(true);
      printOutput(
        {
          buildLabel: schema.buildLabel,
          source: schema.source,
          routeCount: schema.routes.length,
          syncedAt: schema.syncedAt,
        },
        opts.json,
        () => {
          console.log(
            `Synced ${schema.routes.length} routes (${schema.source}, build=${schema.buildLabel})`,
          );
        },
      );
    });

  // --- threads & history ---
  program
    .command("threads")
    .description("List persistent Muse side chats")
    .option("--all", "Include archived chats")
    .option("--json", "Output JSON")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      const threads = await client.listThreads({ includeArchived: Boolean(opts.all) });
      printOutput(threads, opts.json, () => {
        if (threads.length === 0) {
          console.log("No side chats found.");
          return;
        }
        for (const t of threads) {
          const flags = [
            t.pinned ? "PIN" : "",
            t.archived ? "ARCH" : "",
            t.alias ? `alias=${t.alias}` : "",
          ]
            .filter(Boolean)
            .join(", ");
          console.log(
            `- ${t.sessionId}${flags ? ` [${flags}]` : ""}: ${t.title ?? "(untitled)"}`,
          );
        }
      });
    });

  program
    .command("history")
    .description("Read Muse chat history")
    .option("-s, --session <idOrAlias>", "Side-chat session ID or alias (default: main chat)")
    .option("-l, --limit <n>", "Max events", "20")
    .option("--raw", "Include redacted raw event payloads")
    .option("--json", "Output JSON")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      const res = await client.getHistory({
        session: opts.session,
        limit: parsePositiveInt(opts.limit, "--limit") ?? 20,
        includeRaw: Boolean(opts.raw),
      });
      printOutput(res, opts.json, () => {
        for (const ev of res.events) {
          if (!ev.text && !opts.raw) continue;
          console.log(`[${ev.seq ?? "?"} ${ev.role ?? ev.eventName ?? "?"}] ${ev.text}`);
        }
      });
    });

  // --- ask / chat / watch ---
  program
    .command("ask <prompt>")
    .description("Send a prompt to Muse and wait for the genuine reply")
    .option("-s, --session <idOrAlias>", "Side-chat session ID or local alias")
    .option("--new-thread", "Start a new persistent side chat first")
    .option("--title <title>", "Title for a new side chat")
    .option("--alias <alias>", "Assign a local alias to the target side chat")
    .option("--no-wait", "Fire-and-forget (return immediately after send)")
    .option("--no-save-media", "Do not auto-download media URLs in the reply")
    .option("-o, --output-dir <dir>", "Directory to save downloaded media")
    .option("--timeout <ms>", "Wait timeout in ms", "90000")
    .option("--json", "Output JSON")
    .action(async (prompt: string, opts) => {
      const client = new MuseAssistantClient();
      const res = await client.ask({
        prompt,
        session: opts.session,
        newThread: Boolean(opts.newThread),
        title: opts.title,
        alias: opts.alias,
        wait: opts.wait,
        saveMedia: opts.saveMedia,
        outputDir: opts.outputDir,
        timeoutMs: parsePositiveInt(opts.timeout, "--timeout") ?? 90_000,
      });
      printOutput(res, opts.json, () => {
        if (res.reply?.text) {
          console.log(res.reply.text);
        } else if (res.note) {
          console.log(res.note);
        }
        if (res.media && res.media.length > 0) {
          console.log("\nDownloaded media:");
          for (const m of res.media) {
            console.log(`- ${m.filePath} (${m.bytes} bytes)`);
          }
        }
      });
      if (!res.ok) process.exitCode = 1;
    });

  program
    .command("chat")
    .description("Start an interactive multi-turn chat REPL with Muse")
    .option("-s, --session <idOrAlias>", "Side-chat session ID or alias")
    .option("--new-thread", "Start a new persistent side chat first")
    .option("--title <title>", "Title for a new side chat")
    .option("--alias <alias>", "Local alias for the side chat")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      let sessionId = opts.session as string | undefined;
      if (opts.newThread && !sessionId) {
        const started = await client.startSession(opts.title, opts.alias);
        sessionId = started.sessionId || undefined;
        if (sessionId) console.log(`Started side chat: ${sessionId}`);
      }
      const rl = readline.createInterface({ input, output });
      console.log('Muse interactive chat. Type "/exit" to quit.');
      try {
        while (true) {
          const line = (await rl.question("\nYou> ")).trim();
          if (!line) continue;
          if (line === "/exit" || line === "/quit") break;
          const res = await client.ask({
            prompt: line,
            session: sessionId,
            alias: opts.alias,
          });
          if (res.sessionId && !sessionId) sessionId = res.sessionId;
          console.log(`\nMuse> ${res.reply?.text ?? res.note ?? "(no reply)"}`);
          if (res.media && res.media.length > 0) {
            for (const m of res.media) {
              console.log(`  [media] ${m.filePath}`);
            }
          }
        }
      } finally {
        rl.close();
      }
    });

  program
    .command("watch")
    .description("Tail live Muse chat events (NDJSON)")
    .option("-n, --max <n>", "Max events", "50")
    .option("--timeout <ms>", "Overall timeout in ms", "60000")
    .option("--all", "Include agent.status heartbeats")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      const events = await client.watchEvents({
        maxRecords: parsePositiveInt(opts.max, "--max") ?? 50,
        overallTimeoutMs: parsePositiveInt(opts.timeout, "--timeout") ?? 60_000,
      });
      for (const ev of events) {
        const et = String(ev.event ?? ev.type ?? "");
        if (et === "agent.status" && !opts.all) continue;
        console.log(JSON.stringify(ev));
      }
    });

  // --- session ---
  const sessionCmd = program
    .command("session")
    .description("Manage Muse side chats");

  sessionCmd
    .command("start")
    .description("Start a new persistent side chat")
    .option("--title <title>", "Optional title")
    .option("--alias <alias>", "Optional local alias")
    .option("--json", "Output JSON")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      const res = await client.startSession(opts.title, opts.alias);
      printOutput(res, opts.json);
    });

  sessionCmd
    .command("rename <session> <title>")
    .description("Rename a side chat")
    .action(async (session: string, title: string) => {
      const client = new MuseAssistantClient();
      const id = await client.renameSession(session, title);
      console.log(`Renamed ${id} -> "${title}"`);
    });

  for (const op of ["pin", "unpin", "archive", "unarchive"] as const) {
    sessionCmd
      .command(`${op} <session>`)
      .description(`${op} a side chat`)
      .action(async (session: string) => {
        const client = new MuseAssistantClient();
        const id = await client.mutateSession(op, session);
        console.log(`${op}: ${id}`);
      });
  }

  sessionCmd
    .command("seen <session>")
    .description("Mark a thread as seen")
    .action(async (session: string) => {
      const client = new MuseAssistantClient();
      const id = await client.markSeen(session);
      console.log(`Marked seen: ${id}`);
    });

  sessionCmd
    .command("delete <session>")
    .description("Permanently delete a side chat")
    .action(async (session: string) => {
      const client = new MuseAssistantClient();
      const id = await client.deleteSession(session);
      console.log(`Deleted: ${id}`);
    });

  // --- feed / goals / ideas / approvals ---
  const feedCmd = program
    .command("feed")
    .description("Inspect Muse personalized feed")
    .option("-l, --limit <n>", "Limit number of feed items")
    .option("--json", "Output JSON")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      const items = await client.listFeed(parsePositiveInt(opts.limit, "--limit"));
      printOutput(items, opts.json, () => {
        for (const item of items) {
          console.log(`- [${item.date ?? "?"}] ${item.title ?? item.id ?? "(untitled)"}`);
        }
      });
    });

  feedCmd
    .command("status")
    .description("Show feed refresh status")
    .action(async () => {
      const client = new MuseAssistantClient();
      printOutput(await client.getFeedStatus(), true);
    });

  feedCmd
    .command("react <unitId> [reaction]")
    .description("React to a feed unit")
    .action(async (unitId: string, reaction = "love") => {
      const client = new MuseAssistantClient();
      printOutput(await client.reactFeedUnit(unitId, reaction), true);
    });

  const goalsCmd = program
    .command("goals")
    .description("List Muse goals")
    .option("-l, --limit <n>", "Limit number of goals")
    .option("--json", "Output JSON")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      const goals = await client.listGoals(parsePositiveInt(opts.limit, "--limit"));
      printOutput(goals, opts.json);
    });

  goalsCmd
    .command("show <id>")
    .description("Show a specific goal")
    .action(async (id: string) => {
      const client = new MuseAssistantClient();
      printOutput(await client.getGoal(id), true);
    });

  const ideasCmd = program
    .command("ideas")
    .description("List Muse idea cards")
    .option("-l, --limit <n>", "Limit number of idea cards")
    .option("--json", "Output JSON")
    .action(async (opts) => {
      const client = new MuseAssistantClient();
      const ideas = await client.listIdeaCards(parsePositiveInt(opts.limit, "--limit"));
      printOutput(ideas, opts.json);
    });

  ideasCmd
    .command("show <id>")
    .description("Show a specific idea card")
    .action(async (id: string) => {
      const client = new MuseAssistantClient();
      printOutput(await client.getIdeaCard(id), true);
    });

  ideasCmd
    .command("exec <id>")
    .description("Execute an idea card")
    .option("-s, --session <idOrAlias>", "Target side chat")
    .action(async (id: string, opts) => {
      const client = new MuseAssistantClient();
      printOutput(await client.executeIdeaCard(id, opts.session), true);
    });

  const approvalsCmd = program
    .command("approvals")
    .description("List pending sentinel egress approvals")
    .action(async () => {
      const client = new MuseAssistantClient();
      printOutput(await client.listApprovals(), true);
    });

  approvalsCmd
    .command("decide <id> <decision>")
    .description("Approve or deny a pending sentinel approval (approve | deny)")
    .action(async (id: string, decision: string) => {
      if (decision !== "approve" && decision !== "deny") {
        throw new Error('Decision must be "approve" or "deny".');
      }
      const client = new MuseAssistantClient();
      printOutput(await client.decideApproval(id, decision), true);
    });

  // --- raw escape hatch ---
  program
    .command("raw <method>")
    .description("Call any validated gateway route method (escape hatch)")
    .option("--body <json>", "JSON request body")
    .option("--param <k=v...>", "Path parameters k=v", [])
    .option("--query <k=v...>", "Query parameters k=v", [])
    .option("--timeout <ms>", "Request timeout in ms", "30000")
    .action(async (method: string, opts) => {
      const client = new MuseAssistantClient();
      const body = opts.body ? (JSON.parse(opts.body) as unknown) : undefined;
      const parseKv = (arr: string[]) => {
        const out: Record<string, string> = {};
        for (const item of arr) {
          const idx = item.indexOf("=");
          if (idx <= 0) throw new Error(`Invalid parameter "${item}"; expected k=v`);
          out[item.slice(0, idx)] = item.slice(idx + 1);
        }
        return out;
      };
      const pathParams = parseKv(opts.param ?? []);
      const queryParams = parseKv(opts.query ?? []);
      const res = await client.rawCall(method, {
        body,
        pathParams: Object.keys(pathParams).length > 0 ? pathParams : undefined,
        queryParams: Object.keys(queryParams).length > 0 ? queryParams : undefined,
        timeoutMs: parsePositiveInt(opts.timeout, "--timeout") ?? 30_000,
      });
      printOutput(res, true);
    });

  // --- mcp ---
  program
    .command("mcp")
    .description("Start the Muse Assistant MCP server over stdio")
    .action(async () => {
      await startMcpStdioServer();
    });

  return program;
}

export async function runCli(argv = process.argv): Promise<void> {
  const program = createCliProgram();
  await program.parseAsync(argv);
}
