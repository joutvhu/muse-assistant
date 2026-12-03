import { MuseAskResponse, MuseStatusReport } from "../core/client.js";
import {
  MuseChatEventRow,
  MuseFeedItem,
  MuseGoalSummary,
  MuseIdeaCardSummary,
  MuseThreadSummary,
} from "../core/protocol/muse-api.js";

function pickDefined(
  src: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (src[key] !== undefined) {
      out[key] = src[key];
    }
  }
  return out;
}

function summarizeGatewayHealth(health: unknown): unknown {
  if (!health || typeof health !== "object" || Array.isArray(health)) {
    return health;
  }
  const h = health as Record<string, unknown>;
  const hasHeavySections =
    "resources" in h ||
    "core_loop" in h ||
    "components" in h ||
    "scheduler_loop" in h;
  if (!hasHeavySections && Object.keys(h).length <= 12) {
    return health;
  }

  const summary = pickDefined(h, [
    "status",
    "all_healthy",
    "ws_reachable",
    "root_agent_available",
    "root_turn_active",
    "liveness_valid",
    "storage_status",
    "active_turn_count",
    "active_subagent_count",
    "active_scheduled_run_count",
    "active_runtime_work_count",
    "has_active_connection",
    "has_active_voice_call",
    "daemon_metrics_reachable",
    "checked_at_ms",
    "health_source",
    "error",
  ]);

  if (h.build && typeof h.build === "object" && !Array.isArray(h.build)) {
    const b = pickDefined(h.build as Record<string, unknown>, [
      "version",
      "git_sha",
      "build_time",
    ]);
    if (Object.keys(b).length > 0) summary.build = b;
  }

  if (
    h.resources &&
    typeof h.resources === "object" &&
    !Array.isArray(h.resources)
  ) {
    const r = pickDefined(h.resources as Record<string, unknown>, [
      "cpu_usage_percent",
      "memory_usage_percent",
      "disk_usage_percent",
      "vm_uptime",
    ]);
    if (Object.keys(r).length > 0) summary.resources = r;
  }

  if (Array.isArray(h.components)) {
    const unhealthy = h.components
      .filter((c): c is Record<string, unknown> => {
        if (!c || typeof c !== "object") return false;
        const healthy = (c as Record<string, unknown>).healthy;
        return healthy !== "ALIVE" && healthy !== true;
      })
      .map((c) => pickDefined(c, ["name", "healthy", "active_state", "message"]));
    summary.components = {
      total: h.components.length,
      unhealthy,
    };
  }

  if (
    h.scheduler_loop &&
    typeof h.scheduler_loop === "object" &&
    !Array.isArray(h.scheduler_loop)
  ) {
    const s = pickDefined(h.scheduler_loop as Record<string, unknown>, [
      "state",
      "tick_stale",
      "failing_stage",
      "blocked_stage",
      "last_tick_age_secs",
    ]);
    if (Object.keys(s).length > 0) summary.scheduler = s;
  }

  return summary;
}

function summarizeGatewayIdentity(identity: unknown): unknown {
  if (!identity || typeof identity !== "object" || Array.isArray(identity)) {
    return identity;
  }
  const id = identity as Record<string, unknown>;
  if (!("avatar" in id) && Object.keys(id).length <= 8) {
    return identity;
  }
  const { avatar, ...rest } = id;
  return {
    ...rest,
    hasAvatar: Boolean(avatar),
  };
}

export function formatMcpStatus(status: MuseStatusReport): Record<string, unknown> {
  return {
    authenticated: status.authenticated,
    vmId: status.vmId ?? null,
    nodeId: status.nodeId,
    cookies: {
      hasStore: status.cookies.hasStore,
      hasHatchSess: status.cookies.hasHatchSess,
      totalCookies: status.cookies.totalCookies,
      missingRecommended: status.cookies.missingRecommended,
    },
    schema: status.schema,
    ...(status.gateway
      ? {
          gateway: {
            ...status.gateway,
            health: summarizeGatewayHealth(status.gateway.health),
            identity: summarizeGatewayIdentity(status.gateway.identity),
          },
        }
      : {}),
    ...(status.error ? { error: status.error } : {}),
  };
}

export function formatMcpThreads(
  threads: Array<MuseThreadSummary & { alias?: string }>,
): Record<string, unknown> {
  return {
    count: threads.length,
    threads,
  };
}

export function formatMcpHistory(res: {
  sessionId?: string;
  alias?: string;
  events: MuseChatEventRow[];
}): Record<string, unknown> {
  return {
    sessionId: res.sessionId ?? "main",
    ...(res.alias ? { alias: res.alias } : {}),
    count: res.events.length,
    events: res.events,
  };
}

export function formatMcpAskResponse(
  res: MuseAskResponse,
): Record<string, unknown> {
  return {
    ok: res.ok,
    sent: res.sent,
    streamId: res.streamId,
    sessionId: res.sessionId ?? "main",
    ...(res.alias ? { alias: res.alias } : {}),
    isNewSession: res.isNewSession,
    waiting: res.waiting,
    ...(res.timedOut ? { timedOut: true } : {}),
    ...(res.reply ? { reply: res.reply } : {}),
    ...(res.mediaUrls ? { mediaUrls: res.mediaUrls } : {}),
    ...(res.media ? { media: res.media } : {}),
    ...(res.mediaErrors ? { mediaErrors: res.mediaErrors } : {}),
    ...(res.note ? { note: res.note } : {}),
  };
}

export function formatMcpFeed(
  view: "feed" | "goals" | "ideas",
  items: MuseFeedItem[] | MuseGoalSummary[] | MuseIdeaCardSummary[],
): Record<string, unknown> {
  return {
    view,
    count: items.length,
    items,
  };
}
