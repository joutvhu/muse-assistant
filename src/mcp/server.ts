import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MuseAssistantClient } from "../core/client.js";
import { getPackageVersion } from "../core/config/paths.js";
import {
  formatMcpAskResponse,
  formatMcpFeed,
  formatMcpHistory,
  formatMcpStatus,
  formatMcpThreads,
} from "./format.js";

function toToolError(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true as const,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ error: message }),
      },
    ],
  };
}

function toJsonResult(data: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

export function createMuseMcpServer(): McpServer {
  const client = new MuseAssistantClient();

  const server = new McpServer(
    {
      name: "muse-assistant",
      title: "Muse Assistant",
      version: getPackageVersion(),
      description:
        "Browser-free MCP server for Meta Muse (muse.ai) over Noise-XX WebSocket: delegates research, browser/VM tasks, image/video creation, side chats, feed/goals/ideas, and human-in-the-loop approvals.",
    },
    {
      instructions:
        "Use Muse Assistant to delegate tasks to the user's personal Meta Muse agent (muse.ai): (1) run browser/computer-use tasks, research, or media creation via `muse_chat`, (2) inspect persistent side chats, history, or pending sentinel approvals via `muse_sessions`, (3) read personalized feeds, goals, or idea cards via `muse_feed`, and (4) manage side chats or approve/deny pending agent actions via `muse_manage_session`. If the VM is sleeping, call `muse_wake`.",
    },
  );

  server.registerTool(
    "muse_status",
    {
      title: "Check Muse Status",
      description:
        "Check Muse authentication status, assigned VM ID, VM reachability/health, identity, session count, unread count, and synced schema build label.",
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const status = await client.status();
        return toJsonResult(formatMcpStatus(status));
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "muse_wake",
    {
      title: "Wake Muse VM",
      description:
        "Request a wake-up for the user's personal Muse VM when it is sleeping or temporarily unavailable.",
      inputSchema: {},
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () => {
      try {
        const res = await client.wake();
        return toJsonResult({ ok: true, ...res });
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "muse_sessions",
    {
      title: "List or Inspect Muse Sessions",
      description:
        "Read-only inspector for Muse chats and pending approvals. Pass `session` (ID or local alias) or `history: true` to read messages, pass `approvals: true` to inspect pending sentinel approvals, or omit both to list persistent side chats.",
      inputSchema: {
        session: z
          .string()
          .min(1)
          .optional()
          .describe("Side-chat session ID or local alias to inspect"),
        history: z
          .boolean()
          .optional()
          .describe("Read main chat history when `session` is omitted"),
        approvals: z
          .boolean()
          .optional()
          .describe("List pending sentinel egress approvals instead of chats"),
        includeArchived: z
          .boolean()
          .optional()
          .describe("Include archived side chats when listing"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum number of history events to return (default: 20)"),
        raw: z
          .boolean()
          .optional()
          .describe("Include redacted raw event metadata in history"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ session, history, approvals, includeArchived, limit, raw }) => {
      try {
        if (approvals) {
          const data = await client.listApprovals();
          return toJsonResult({ approvals: data });
        }
        if (session || history) {
          const res = await client.getHistory({
            session,
            limit,
            includeRaw: raw,
          });
          return toJsonResult(formatMcpHistory(res));
        }
        const threads = await client.listThreads({
          includeArchived: Boolean(includeArchived),
        });
        return toJsonResult(formatMcpThreads(threads));
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "muse_chat",
    {
      title: "Chat or Delegate Work to Muse",
      description:
        "Send natural-language instructions or prompts to the Muse agent (main chat or a specific side chat). Optionally start a new side chat, wait for the genuine assistant reply, or dispatch fire-and-forget for long computer-use jobs, and auto-download any returned media links.",
      inputSchema: {
        prompt: z
          .string()
          .min(1)
          .describe("Message or task instruction to send to Muse"),
        session: z
          .string()
          .min(1)
          .optional()
          .describe("Existing side-chat session ID or local alias (omit for main chat)"),
        newThread: z
          .boolean()
          .optional()
          .describe("Start a fresh persistent side chat before sending"),
        title: z
          .string()
          .min(1)
          .optional()
          .describe("Optional title when `newThread` is true"),
        alias: z
          .string()
          .min(1)
          .optional()
          .describe("Optional local alias to remember this side chat"),
        wait: z
          .boolean()
          .optional()
          .describe("Wait for the genuine assistant reply (default: true)"),
        fireAndForget: z
          .boolean()
          .optional()
          .describe("Return immediately after gateway accepts the send"),
        saveMedia: z
          .boolean()
          .optional()
          .describe("Auto-download media URLs in the reply to disk (default: true)"),
        outputDir: z
          .string()
          .optional()
          .describe("Override output directory for downloaded media"),
        timeoutMs: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Wait timeout in milliseconds (default: 90000)"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (
      {
        prompt,
        session,
        newThread,
        title,
        alias,
        wait,
        fireAndForget,
        saveMedia,
        outputDir,
        timeoutMs,
      },
      extra,
    ) => {
      const progressToken = extra?._meta?.progressToken;
      let progressStep = 0;
      let lastStageMessage = "Running Muse task...";
      const sendProgress = (message: string) => {
        if (progressToken === undefined) return;
        progressStep += 1;
        void extra
          .sendNotification({
            method: "notifications/progress",
            params: {
              progressToken,
              progress: progressStep,
              message,
            },
          })
          .catch(() => {});
      };

      let heartbeat: NodeJS.Timeout | undefined;
      if (progressToken !== undefined) {
        const startedAt = Date.now();
        heartbeat = setInterval(() => {
          const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
          sendProgress(`${lastStageMessage} (${elapsedSec}s elapsed)`);
        }, 10_000);
        if (typeof heartbeat.unref === "function") heartbeat.unref();
      }

      try {
        const res = await client.ask({
          prompt,
          session,
          newThread,
          title,
          alias,
          wait,
          fireAndForget,
          saveMedia,
          outputDir,
          timeoutMs,
          signal: extra?.signal,
          onProgress: (ev) => {
            lastStageMessage = ev.message;
            sendProgress(ev.message);
          },
        });
        return toJsonResult(formatMcpAskResponse(res));
      } catch (err) {
        return toToolError(err);
      } finally {
        if (heartbeat) clearInterval(heartbeat);
      }
    },
  );

  server.registerTool(
    "muse_feed",
    {
      title: "Read Muse Feed, Goals, or Idea Cards",
      description:
        "Read-only access to Muse personalized feed items, goals, or idea cards (or inspect a specific goal/idea card by ID).",
      inputSchema: {
        view: z
          .enum(["feed", "goals", "ideas"])
          .optional()
          .describe("What to read (default: feed)"),
        id: z
          .string()
          .min(1)
          .optional()
          .describe("Optional goal ID or ideaCardId to fetch full detail"),
        limit: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of feed items to return"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ view = "feed", id, limit }) => {
      try {
        if (view === "goals") {
          if (id) {
            return toJsonResult({ view, id, detail: await client.getGoal(id) });
          }
          return toJsonResult(
            formatMcpFeed("goals", await client.listGoals(limit)),
          );
        }
        if (view === "ideas") {
          if (id) {
            return toJsonResult({
              view,
              id,
              detail: await client.getIdeaCard(id),
            });
          }
          return toJsonResult(
            formatMcpFeed("ideas", await client.listIdeaCards(limit)),
          );
        }
        return toJsonResult(formatMcpFeed("feed", await client.listFeed(limit)));
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "muse_manage_session",
    {
      title: "Manage Muse Session, Idea, or Approval",
      description:
        "Non-destructive mutations: start a side chat, rename/pin/unpin/archive/unarchive/mark_seen a session, decide a pending sentinel approval, or execute an idea card.",
      inputSchema: {
        action: z
          .enum([
            "start",
            "rename",
            "pin",
            "unpin",
            "archive",
            "unarchive",
            "mark_seen",
            "decide_approval",
            "execute_idea",
          ])
          .describe("Operation to perform"),
        session: z
          .string()
          .min(1)
          .optional()
          .describe("Session ID or local alias (target for session actions or idea execution)"),
        title: z
          .string()
          .min(1)
          .optional()
          .describe("Title for `start` or `rename`"),
        alias: z
          .string()
          .min(1)
          .optional()
          .describe("Optional local alias when starting a new session"),
        id: z
          .string()
          .min(1)
          .optional()
          .describe("Approval ID (for `decide_approval`) or Idea Card ID (for `execute_idea`)"),
        decision: z
          .enum(["approve", "deny"])
          .optional()
          .describe("Approval decision for `decide_approval`"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async ({ action, session, title, alias, id, decision }) => {
      try {
        if (action === "start") {
          const started = await client.startSession(title, alias);
          return toJsonResult({ ok: true, action, ...started });
        }
        if (action === "rename") {
          if (!session || !title) {
            throw new Error("`rename` requires both `session` and `title`.");
          }
          const sessionId = await client.renameSession(session, title);
          return toJsonResult({ ok: true, action, sessionId, title });
        }
        if (
          action === "pin" ||
          action === "unpin" ||
          action === "archive" ||
          action === "unarchive"
        ) {
          if (!session) throw new Error(`\`${action}\` requires \`session\`.`);
          const sessionId = await client.mutateSession(action, session);
          return toJsonResult({ ok: true, action, sessionId });
        }
        if (action === "mark_seen") {
          if (!session) throw new Error("`mark_seen` requires `session`.");
          const sessionId = await client.markSeen(session);
          return toJsonResult({ ok: true, action, sessionId });
        }
        if (action === "decide_approval") {
          if (!id || !decision) {
            throw new Error(
              "`decide_approval` requires both `id` and `decision` (`approve` | `deny`).",
            );
          }
          const result = await client.decideApproval(id, decision);
          return toJsonResult({ ok: true, action, id, decision, result });
        }
        if (action === "execute_idea") {
          if (!id) throw new Error("`execute_idea` requires `id`.");
          const result = await client.executeIdeaCard(id, session);
          return toJsonResult({ ok: true, action, id, result });
        }
        throw new Error(`Unsupported action: ${String(action)}`);
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  server.registerTool(
    "muse_delete_session",
    {
      title: "Delete Muse Session",
      description:
        "Permanently delete a Muse side chat from the account and local session store.",
      inputSchema: {
        session: z
          .string()
          .min(1)
          .describe("Session ID or local alias to delete"),
        confirm: z
          .boolean()
          .describe("Must be true to confirm permanent deletion"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ session, confirm }) => {
      try {
        if (!confirm) {
          throw new Error("Deletion aborted: set `confirm: true` to delete.");
        }
        const sessionId = await client.deleteSession(session);
        return toJsonResult({ ok: true, sessionId, deleted: true });
      } catch (err) {
        return toToolError(err);
      }
    },
  );

  return server;
}

export async function startMcpStdioServer(): Promise<void> {
  const server = createMuseMcpServer();

  const shutdown = () => process.exit(0);
  const ignoreEpipe = (err: NodeJS.ErrnoException) => {
    if (err?.code === "EPIPE" || /EPIPE/i.test(err?.message || "")) {
      process.exit(0);
    }
  };

  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.stdout.on("error", ignoreEpipe);
  process.stderr.on("error", ignoreEpipe);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}
