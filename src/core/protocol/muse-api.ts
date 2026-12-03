import { MuseGateway } from "../transport/gateway.js";

const SECRET_KEY_RE =
  /(?:token|secret|cookie|password|credential|authorization|private_key|api[_-]?key)/i;
const SECRET_TEXT_RE =
  /("?(?:access_token|auth_token|hatch_token|api[_-]?key|cookie|password|secret)"?\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi;
const SECRET_ASSIGN_RE =
  /((?:access_token|auth_token|hatch_token|api[_-]?key|cookie|password|secret)\s*[=:]\s*)[^\s&,;]+/gi;
const BEARER_RE = /(Bearer\s+)[^\s,;]+/gi;

export function redactText(value: string): string {
  return value
    .replace(BEARER_RE, "$1[REDACTED]")
    .replace(SECRET_ASSIGN_RE, "$1[REDACTED]")
    .replace(SECRET_TEXT_RE, "$1[REDACTED]$3");
}

export function redactSecrets<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactText(value) as T;
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item)) as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SECRET_KEY_RE.test(k) ? "[REDACTED]" : redactSecrets(v);
    }
    return out as T;
  }
  return value;
}

export interface MuseThreadSummary {
  sessionId: string;
  title?: string;
  pinned: boolean;
  archived: boolean;
  isThread?: boolean;
  updatedAt?: string;
  updatedAtMs?: number;
}

export interface MuseChatEventRow {
  seq?: number;
  eventName?: string;
  role?: string;
  messageId?: string;
  replyToMessageId?: string;
  text: string;
  timestamp?: string | number;
  raw?: Record<string, unknown>;
}

export interface MuseStatusSummary {
  vmId: string;
  reachable: boolean;
  health: unknown;
  identity: unknown;
  sessionCount: number | null;
  unreadCount: number | null;
  unread: unknown;
}

export interface MuseFeedItem {
  id?: string;
  title?: string;
  content?: string;
  date?: string;
  edition?: string;
  source?: string;
  url?: string;
  publishedAt?: string;
}

export interface MuseGoalSummary {
  id?: string;
  title?: string;
  status?: string;
  subtitle?: string;
}

export interface MuseIdeaCardSummary {
  id?: string;
  title?: string;
  section?: string;
}

function formatUpdatedAt(session: Record<string, unknown>): string | undefined {
  const ms = session.updated_at_ms;
  if (typeof ms === "number" && ms > 0) {
    return new Date(ms).toISOString();
  }
  for (const k of ["updated_at", "last_updated", "last_updated_at"]) {
    if (session[k] !== undefined && session[k] !== null) {
      return String(session[k]);
    }
  }
  return undefined;
}

function parseUnreadCount(value: unknown): number | null {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return Math.trunc(value);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    for (const k of ["unread", "unread_count", "count", "total"]) {
      if (typeof obj[k] === "number") return Math.trunc(obj[k] as number);
    }
  }
  return null;
}

export function mapChatEvent(
  event: Record<string, unknown>,
  includeRaw = false,
): MuseChatEventRow {
  const payload =
    event.payload && typeof event.payload === "object"
      ? (event.payload as Record<string, unknown>)
      : {};
  const text = String(
    payload.display_text ?? payload.content ?? event.text ?? "",
  );
  const role = (payload.role ?? event.role ?? event.event_name) as
    | string
    | undefined;
  const row: MuseChatEventRow = {
    seq: typeof event.seq === "number" ? event.seq : undefined,
    eventName: (event.event_name ?? event.event ?? event.type) as
      | string
      | undefined,
    role,
    messageId: (payload.message_id ?? event.message_id) as string | undefined,
    replyToMessageId: (payload.reply_to_message_id ??
      event.reply_to_message_id) as string | undefined,
    text,
    timestamp: (event.timestamp ??
      event.created_at ??
      payload.timestamp) as string | number | undefined,
  };
  if (includeRaw) {
    row.raw = redactSecrets(event);
  }
  return row;
}

/**
 * Genuine assistant replies in Muse chat history are `message.assistant` events
 * with `seq > baseline` and an empty `reply_to_message_id`. Proactive pushes
 * (Telegram drafts, background task pings) carry a self-referential `reply_to_message_id`.
 */
export function isGenuineAssistantReply(
  event: Record<string, unknown>,
  baselineSeq: number,
): boolean {
  if (event.event_name !== "message.assistant") return false;
  const seq = typeof event.seq === "number" ? event.seq : 0;
  if (seq <= baselineSeq) return false;
  const payload =
    event.payload && typeof event.payload === "object"
      ? (event.payload as Record<string, unknown>)
      : {};
  if (event.reply_to_message_id || payload.reply_to_message_id) return false;
  if (!(payload.display_text || payload.content)) return false;
  if ("display_text_ready" in payload && !payload.display_text_ready) {
    return false;
  }
  return true;
}

export async function fetchGatewayStatus(
  gw: MuseGateway,
): Promise<MuseStatusSummary> {
  const sessions = await gw.callJson<Record<string, unknown>>("sessions.list");
  const unread = await gw.callJson<unknown>("chat.unread_count");
  const identity = await gw.callJson<unknown>("identity");
  let health: unknown;
  try {
    health = await gw.callJson<unknown>("vm.health");
  } catch (err) {
    health = { error: err instanceof Error ? err.message : String(err) };
  }
  const list = Array.isArray(sessions.sessions) ? sessions.sessions : [];
  return redactSecrets({
    vmId: gw.vmId,
    reachable: true,
    health,
    identity,
    sessionCount: Array.isArray(sessions.sessions) ? list.length : null,
    unreadCount: parseUnreadCount(unread),
    unread,
  });
}

function mapThreadSummary(rec: Record<string, unknown>): MuseThreadSummary {
  return {
    sessionId: String(rec.session_id ?? ""),
    title: typeof rec.title === "string" ? rec.title : undefined,
    pinned: Boolean(rec.pinned),
    archived: Boolean(rec.archived),
    isThread: typeof rec.is_thread === "boolean" ? rec.is_thread : undefined,
    updatedAt: formatUpdatedAt(rec),
    updatedAtMs:
      typeof rec.updated_at_ms === "number" ? rec.updated_at_ms : undefined,
  };
}

export async function listGatewayThreads(
  gw: MuseGateway,
  options: { includeArchived?: boolean } = {},
): Promise<MuseThreadSummary[]> {
  const activeData = await gw.callJson<Record<string, unknown>>("sessions.list");
  const archivedData = options.includeArchived
    ? await gw.callJson<Record<string, unknown>>("sessions.list", {
        query: { view: "archived" },
      })
    : null;

  const byId = new Map<string, MuseThreadSummary>();
  const anonymousRows: MuseThreadSummary[] = [];
  const collect = (data: Record<string, unknown> | null) => {
    if (!data) return;
    const sessions = Array.isArray(data.sessions) ? data.sessions : [];
    for (const s of sessions) {
      if (!s || typeof s !== "object") continue;
      const row = mapThreadSummary(s as Record<string, unknown>);
      if (!options.includeArchived && row.archived) continue;
      if (row.sessionId) {
        byId.set(row.sessionId, row);
      } else {
        anonymousRows.push(row);
      }
    }
  };

  collect(activeData);
  collect(archivedData);
  return redactSecrets([...byId.values(), ...anonymousRows]);
}

export async function getGatewayHistory(
  gw: MuseGateway,
  options: { sessionId?: string; limit?: number; includeRaw?: boolean } = {},
): Promise<MuseChatEventRow[]> {
  const limit = options.limit ?? 20;
  const params: Record<string, unknown> = { limit };
  if (options.sessionId) params.session_id = options.sessionId;
  const data = await gw.callJson<Record<string, unknown>>("chat.history", {
    body: params,
  });
  const events = Array.isArray(data.chat_events) ? data.chat_events : [];
  return events
    .filter((e): e is Record<string, unknown> => Boolean(e && typeof e === "object"))
    .map((e) => mapChatEvent(e, Boolean(options.includeRaw)));
}

export async function startGatewaySession(
  gw: MuseGateway,
  title?: string,
): Promise<{ sessionId: string; raw: unknown }> {
  const params: Record<string, unknown> = {
    origin: "fresh",
    lifecycle: "persistent",
  };
  if (title) params.title = title;
  const res = await gw.callJson<Record<string, unknown>>("session.start", {
    body: {
      method: "/api/session/start",
      params,
    },
  });
  let sessionId = "";
  if (typeof res.session_id === "string" && res.session_id) {
    sessionId = res.session_id;
  } else if (
    res.session &&
    typeof res.session === "object" &&
    typeof (res.session as Record<string, unknown>).session_id === "string"
  ) {
    sessionId = (res.session as Record<string, unknown>).session_id as string;
  }
  return { sessionId, raw: redactSecrets(res) };
}

export async function mutateGatewaySession(
  gw: MuseGateway,
  op: "rename" | "pin" | "unpin" | "archive" | "unarchive" | "delete",
  sessionId: string,
  title?: string,
): Promise<unknown> {
  if (op === "rename") {
    return redactSecrets(
      await gw.callJson("session.rename", {
        body: { session_id: sessionId, title: title ?? "" },
      }),
    );
  }
  return redactSecrets(
    await gw.callJson(`session.${op}`, {
      body: { method: `/api/session/${op}`, session_id: sessionId },
    }),
  );
}

export async function markGatewaySeen(
  gw: MuseGateway,
  threadId: string,
): Promise<unknown> {
  return redactSecrets(
    await gw.callJson("chat.mark_seen", {
      pathParams: { thread_id: threadId },
    }),
  );
}

export async function listGatewayFeed(
  gw: MuseGateway,
  limit?: number,
): Promise<MuseFeedItem[]> {
  const data = await gw.callJson<Record<string, unknown>>("feed.list", {
    query: limit ? { limit } : undefined,
  });
  const rows: MuseFeedItem[] = [];
  const days = Array.isArray(data.days) ? data.days : [];
  for (const day of days) {
    if (!day || typeof day !== "object") continue;
    const dayObj = day as Record<string, unknown>;
    const editions = Array.isArray(dayObj.editions) ? dayObj.editions : [];
    for (const ed of editions) {
      if (!ed || typeof ed !== "object") continue;
      const edObj = ed as Record<string, unknown>;
      const units = Array.isArray(edObj.units) ? edObj.units : [];
      for (const u of units) {
        if (!u || typeof u !== "object") continue;
        const unit = u as Record<string, unknown>;
        rows.push({
          id: (unit.unit_id ?? unit.id) as string | undefined,
          title: typeof unit.title === "string" ? unit.title : undefined,
          content: (unit.content ?? unit.body ?? unit.text) as string | undefined,
          date: (dayObj.local_date ?? dayObj.date) as string | undefined,
          edition: (edObj.kind ?? edObj.edition) as string | undefined,
          source: (unit.source ?? unit.source_name) as string | undefined,
          url: (unit.url ?? unit.canonical_url) as string | undefined,
          publishedAt: (unit.published_at ?? unit.created_at) as
            | string
            | undefined,
        });
      }
    }
  }
  return redactSecrets(limit ? rows.slice(0, limit) : rows);
}

export async function listGatewayGoals(
  gw: MuseGateway,
  limit?: number,
): Promise<MuseGoalSummary[]> {
  const data = await gw.callJson<Record<string, unknown>>("goals.list");
  const goals = Array.isArray(data.goals) ? data.goals : [];
  const rows = goals
    .filter((g): g is Record<string, unknown> => Boolean(g && typeof g === "object"))
    .map((g) => ({
      id: (g.id ?? g.goal_id) as string | undefined,
      title: typeof g.title === "string" ? g.title : undefined,
      status: typeof g.status === "string" ? g.status : undefined,
      subtitle: typeof g.subtitle === "string" ? g.subtitle : undefined,
    }));
  return redactSecrets(limit && limit > 0 ? rows.slice(0, limit) : rows);
}

export async function listGatewayIdeaCards(
  gw: MuseGateway,
  limit?: number,
): Promise<MuseIdeaCardSummary[]> {
  const data = await gw.callJson<Record<string, unknown>>("api.idea-cards.list");
  const sections = Array.isArray(data.sections) ? data.sections : [];
  const rows: MuseIdeaCardSummary[] = [];
  for (const s of sections) {
    if (!s || typeof s !== "object") continue;
    const sec = s as Record<string, unknown>;
    const cards = Array.isArray(sec.cards)
      ? sec.cards
      : Array.isArray(sec.ideas)
        ? sec.ideas
        : [];
    for (const c of cards) {
      if (!c || typeof c !== "object") continue;
      const card = c as Record<string, unknown>;
      rows.push({
        id: (card.id ?? card.ideaCardId) as string | undefined,
        title: typeof card.title === "string" ? card.title : undefined,
        section: typeof sec.title === "string" ? sec.title : undefined,
      });
    }
  }
  return redactSecrets(limit && limit > 0 ? rows.slice(0, limit) : rows);
}

export async function listGatewayApprovals(gw: MuseGateway): Promise<unknown> {
  return redactSecrets(await gw.callJson("egress.approvals"));
}

export async function decideGatewayApproval(
  gw: MuseGateway,
  approvalId: string,
  decision: "approve" | "deny",
): Promise<unknown> {
  return redactSecrets(
    await gw.callJson("egress.approval.decide", {
      pathParams: { approval_id: approvalId },
      body: { decision },
    }),
  );
}
