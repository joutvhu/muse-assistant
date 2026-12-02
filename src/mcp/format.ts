import { MuseAskResponse, MuseStatusReport } from "../core/client.js";
import {
  MuseChatEventRow,
  MuseFeedItem,
  MuseGoalSummary,
  MuseIdeaCardSummary,
  MuseThreadSummary,
} from "../core/protocol/muse-api.js";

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
    ...(status.gateway ? { gateway: status.gateway } : {}),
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
