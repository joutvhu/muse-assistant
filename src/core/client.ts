import fs from "node:fs";
import {
  BrowserLoginOptions,
  loginWithBrowser,
  refreshCookiesWithBrowserProfile,
} from "./auth/cdp-browser.js";
import {
  CookieStore,
  parseCookieImport,
  StoredCookie,
} from "./auth/cookie-store.js";
import {
  AuthRequiredError,
  fetchAccessToken,
  fetchHatchToken,
  fetchSessionInfo,
  GatewayError,
  ProtocolDriftError,
  VMUnavailableError,
  wakeMuseVm,
} from "./auth/muse-auth.js";
import { DeviceConfigStore } from "./config/device.js";
import {
  getBrowserProfileDir,
  getCookiesPath,
  getDataDir,
  getSessionsStorePath,
} from "./config/paths.js";
import {
  DownloadedMediaItem,
  downloadMuseMediaUrl,
  extractMediaUrlsFromTextAndPayload,
} from "./media/media-download.js";
import {
  decideGatewayApproval,
  fetchGatewayStatus,
  getGatewayHistory,
  isGenuineAssistantReply,
  listGatewayApprovals,
  listGatewayFeed,
  listGatewayGoals,
  listGatewayIdeaCards,
  listGatewayThreads,
  mapChatEvent,
  markGatewaySeen,
  MuseChatEventRow,
  MuseFeedItem,
  MuseGoalSummary,
  MuseIdeaCardSummary,
  MuseStatusSummary,
  MuseThreadSummary,
  mutateGatewaySession,
  redactSecrets,
  redactText,
  startGatewaySession,
} from "./protocol/muse-api.js";
import { MuseSchema, SchemaRegistry } from "./protocol/schema-sync.js";
import { LocalSessionStore } from "./sessions/local-store.js";
import { MuseGateway } from "./transport/gateway.js";
import { BrowserHttpClient } from "./transport/http-client.js";

const CACHE_TTL_MS = 10 * 60 * 1000;

function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) {
    return new Promise((r) => setTimeout(r, ms));
  }
  if (signal.aborted) {
    return Promise.reject(signal.reason ?? new Error("Aborted"));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error("Aborted"));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface AskProgressEvent {
  stage: "auth" | "connecting" | "sending" | "polling" | "downloading";
  message: string;
  elapsedMs: number;
}

export interface MuseAskOptions {
  prompt: string;
  session?: string;
  newThread?: boolean;
  title?: string;
  alias?: string;
  wait?: boolean;
  fireAndForget?: boolean;
  saveMedia?: boolean;
  outputDir?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (event: AskProgressEvent) => void;
}

export interface MuseAskResponse {
  ok: boolean;
  sent: boolean;
  streamId: number;
  sessionId?: string;
  alias?: string;
  isNewSession: boolean;
  waiting: boolean;
  timedOut?: boolean;
  reply?: MuseChatEventRow;
  media?: DownloadedMediaItem[];
  mediaUrls?: string[];
  mediaErrors?: Array<{ url: string; error: string }>;
  note?: string;
}

export interface MuseStatusReport {
  dataDir: string;
  nodeId: string;
  vmId?: string;
  cookies: ReturnType<CookieStore["summarize"]>;
  authenticated: boolean;
  schema: { buildLabel: string; source: string; routeCount: number };
  gateway?: MuseStatusSummary;
  error?: string;
}

export type GatewayFactory = (opts: {
  vmId: string;
  hatchToken: string;
  routes: ReturnType<SchemaRegistry["getRouteMap"]>;
}) => Promise<MuseGateway>;

export type AuthTokenProvider = (
  http: BrowserHttpClient,
  vmId: string,
) => Promise<{ accessToken: string; hatchToken: string }>;

export class MuseAssistantClient {
  readonly cookieStore: CookieStore;
  readonly http: BrowserHttpClient;
  readonly schemaRegistry: SchemaRegistry;
  readonly localSessions: LocalSessionStore;
  readonly deviceConfig: DeviceConfigStore;

  private cachedVmId: string | null = null;
  private vmCachedAt = 0;
  private browserRefreshPromise: Promise<boolean> | null = null;
  private readonly gatewayFactory: GatewayFactory;
  private readonly authProvider: AuthTokenProvider;

  constructor(
    options: {
      gatewayFactory?: GatewayFactory;
      authProvider?: AuthTokenProvider;
    } = {},
  ) {
    this.cookieStore = new CookieStore();
    this.http = new BrowserHttpClient(this.cookieStore);
    this.schemaRegistry = new SchemaRegistry();
    this.localSessions = new LocalSessionStore(getSessionsStorePath());
    this.deviceConfig = new DeviceConfigStore();
    this.gatewayFactory =
      options.gatewayFactory ??
      ((opts) =>
        MuseGateway.connect({
          vmId: opts.vmId,
          hatchToken: opts.hatchToken,
          routes: opts.routes,
        }));
    this.authProvider =
      options.authProvider ??
      (async (http, vmId) => {
        const { accessToken } = await fetchAccessToken(http);
        const hatchToken = await fetchHatchToken(http, accessToken, vmId);
        return { accessToken, hatchToken };
      });
  }

  private invalidateCaches(): void {
    this.cachedVmId = null;
    this.vmCachedAt = 0;
  }

  private async tryBrowserProfileRefresh(
    mtimeBefore: number,
  ): Promise<boolean> {
    if (this.browserRefreshPromise) {
      return this.browserRefreshPromise;
    }
    this.browserRefreshPromise = (async () => {
      this.cookieStore.reload();
      if (this.cookieStore.getFileMtimeMs() > mtimeBefore) {
        return true;
      }
      const cookies = await refreshCookiesWithBrowserProfile();
      if (!cookies || cookies.length === 0) {
        return false;
      }
      await this.cookieStore.upsertManyLocked(cookies);
      this.invalidateCaches();
      return true;
    })().finally(() => {
      this.browserRefreshPromise = null;
    });
    return this.browserRefreshPromise;
  }

  private ensureCookiesPresent(): void {
    const summary = this.cookieStore.summarize();
    if (!summary.hasHatchSess) {
      throw new AuthRequiredError(
        "Missing Muse `hatch_sess` cookie. Run `muse-assistant auth login` or `muse-assistant auth import`.",
      );
    }
  }

  private async resolveVmId(force = false): Promise<string> {
    const cfg = this.deviceConfig.load();
    if (cfg.vmId && !force) {
      return cfg.vmId;
    }
    if (
      this.cachedVmId &&
      !force &&
      Date.now() - this.vmCachedAt < CACHE_TTL_MS
    ) {
      return this.cachedVmId;
    }
    const info = await fetchSessionInfo(this.http);
    this.cachedVmId = info.vmId;
    this.vmCachedAt = Date.now();
    await this.deviceConfig.setVmId(info.vmId);
    return info.vmId;
  }

  private async openGateway(): Promise<MuseGateway> {
    this.ensureCookiesPresent();
    const vmId = await this.resolveVmId();
    const { hatchToken } = await this.authProvider(this.http, vmId);
    return this.gatewayFactory({
      vmId,
      hatchToken,
      routes: this.schemaRegistry.getRouteMap(),
    });
  }

  async withGateway<T>(
    fn: (gw: MuseGateway) => Promise<T>,
    options: { idempotent?: boolean } = {},
  ): Promise<T> {
    const idempotent = options.idempotent ?? true;
    const runOnce = async () => {
      const gw = await this.openGateway();
      try {
        return await fn(gw);
      } finally {
        await gw.close().catch(() => {});
      }
    };

    try {
      return await runOnce();
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        const summary = this.cookieStore.summarize();
        if (!summary.hasHatchSess) {
          throw err;
        }
        const mtimeBefore = this.cookieStore.getFileMtimeMs();
        const refreshed = await this.tryBrowserProfileRefresh(mtimeBefore);
        if (refreshed) {
          return await runOnce();
        }
        throw err;
      }
      if (err instanceof ProtocolDriftError && idempotent) {
        await this.schemaRegistry.syncFromWeb(this.http, { force: true });
        return await runOnce();
      }
      throw err;
    }
  }

  async login(
    options: BrowserLoginOptions = {},
  ): Promise<ReturnType<CookieStore["summarize"]>> {
    const cookies = await loginWithBrowser(options);
    this.cookieStore.replaceAll(cookies);
    this.invalidateCaches();
    await this.schemaRegistry.syncFromWeb(this.http).catch(() => {});
    return this.cookieStore.summarize();
  }

  importCookies(rawInput: string): ReturnType<CookieStore["summarize"]> {
    const parsed: StoredCookie[] = parseCookieImport(rawInput);
    if (parsed.length === 0) {
      throw new Error("No valid cookies found in input.");
    }
    this.cookieStore.upsertMany(parsed);
    this.cookieStore.save();
    this.invalidateCaches();
    return this.cookieStore.summarize();
  }

  logout(options: {
    keepProfile?: boolean;
    sessions?: boolean;
    all?: boolean;
  } = {}): {
    clearedCookies: boolean;
    clearedBrowserProfile: boolean;
    clearedSessions: boolean;
  } {
    const clearedCookies = fs.existsSync(getCookiesPath());
    this.cookieStore.clear();
    this.invalidateCaches();

    let clearedBrowserProfile = false;
    if (options.all || !options.keepProfile) {
      const profileDir = getBrowserProfileDir();
      if (fs.existsSync(profileDir)) {
        fs.rmSync(profileDir, { recursive: true, force: true });
        clearedBrowserProfile = true;
      }
    }

    let clearedSessions = false;
    if (options.all || options.sessions) {
      const sessionsPath = getSessionsStorePath();
      if (fs.existsSync(sessionsPath)) {
        fs.unlinkSync(sessionsPath);
        clearedSessions = true;
      }
    }

    return {
      clearedCookies,
      clearedBrowserProfile,
      clearedSessions,
    };
  }

  async syncSchema(force = true): Promise<MuseSchema> {
    return this.schemaRegistry.syncFromWeb(this.http, { force });
  }

  async wake(): Promise<{ vmId: string; status: number; body: unknown }> {
    this.ensureCookiesPresent();
    const vmId = await this.resolveVmId();
    const { accessToken } = await fetchAccessToken(this.http);
    const res = await wakeMuseVm(this.http, accessToken, vmId);
    return { vmId, ...res };
  }

  async status(): Promise<MuseStatusReport> {
    const dev = this.deviceConfig.load();
    const cookies = this.cookieStore.summarize();
    const schema = this.schemaRegistry.getSchema();
    const base: MuseStatusReport = {
      dataDir: getDataDir(),
      nodeId: dev.nodeId,
      vmId: dev.vmId,
      cookies,
      authenticated: false,
      schema: {
        buildLabel: schema.buildLabel,
        source: schema.source,
        routeCount: this.schemaRegistry.getRouteMap().size,
      },
    };

    if (!cookies.hasHatchSess) {
      base.error = "Missing required cookie: hatch_sess";
      return base;
    }

    try {
      const gwStatus = await this.withGateway((gw) => fetchGatewayStatus(gw));
      return {
        ...base,
        vmId: gwStatus.vmId,
        authenticated: true,
        gateway: gwStatus,
      };
    } catch (err) {
      if (err instanceof VMUnavailableError) {
        base.error =
          "Muse VM resolution is temporarily unavailable. Retry or run `muse-assistant wake`.";
      } else {
        base.error = err instanceof Error ? err.message : String(err);
      }
      return base;
    }
  }

  async listThreads(
    options: { includeArchived?: boolean } = {},
  ): Promise<Array<MuseThreadSummary & { alias?: string }>> {
    const threads = await this.withGateway((gw) =>
      listGatewayThreads(gw, options),
    );
    const locals = this.localSessions.list();
    const aliasById = new Map<string, string>();
    for (const l of locals) {
      if (l.alias) aliasById.set(l.sessionId, l.alias);
    }
    return threads.map((t) => ({
      ...t,
      ...(aliasById.has(t.sessionId) ? { alias: aliasById.get(t.sessionId) } : {}),
    }));
  }

  private resolveOptionalSessionId(session?: string): string | undefined {
    if (!session) return undefined;
    const trimmed = session.trim();
    if (!trimmed) return undefined;
    if (trimmed.toLowerCase() === "main" && !this.localSessions.get(trimmed)) {
      return undefined;
    }
    return this.localSessions.resolveSessionId(trimmed);
  }

  async getHistory(options: {
    session?: string;
    limit?: number;
    includeRaw?: boolean;
  } = {}): Promise<{
    sessionId?: string;
    alias?: string;
    events: MuseChatEventRow[];
  }> {
    const resolvedId = this.resolveOptionalSessionId(options.session);
    const local = resolvedId ? this.localSessions.get(resolvedId) : undefined;
    const events = await this.withGateway((gw) =>
      getGatewayHistory(gw, {
        sessionId: resolvedId,
        limit: options.limit,
        includeRaw: options.includeRaw,
      }),
    );
    return {
      sessionId: resolvedId,
      alias: local?.alias,
      events,
    };
  }

  async ask(options: MuseAskOptions): Promise<MuseAskResponse> {
    const startedAt = Date.now();
    const emit = (stage: AskProgressEvent["stage"], message: string) => {
      options.onProgress?.({
        stage,
        message,
        elapsedMs: Date.now() - startedAt,
      });
    };

    if (!options.prompt || !options.prompt.trim()) {
      throw new Error("Prompt must be a non-empty string.");
    }
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("Request aborted.");
    }

    const dev = this.deviceConfig.load();
    let targetSessionId = this.resolveOptionalSessionId(options.session);
    let isNewSession = false;

    emit("auth", "Authenticating with Muse...");

    return this.withGateway(
      async (gw) => {
        if (options.newThread && !targetSessionId) {
          emit("connecting", "Starting a new Muse side chat...");
          const started = await startGatewaySession(gw, options.title);
          if (started.sessionId) {
            targetSessionId = started.sessionId;
            isNewSession = true;
          }
        }

        const scope = targetSessionId ? { session_id: targetSessionId } : {};
        let baselineSeq = 0;
        try {
          const hist = await gw.callJson<Record<string, unknown>>(
            "chat.history",
            { body: { limit: 1, ...scope } },
          );
          const events = Array.isArray(hist.chat_events) ? hist.chat_events : [];
          for (const ev of events) {
            if (ev && typeof ev === "object") {
              const s = (ev as { seq?: unknown }).seq;
              if (typeof s === "number" && s > baselineSeq) baselineSeq = s;
            }
          }
        } catch (err) {
          if (err instanceof GatewayError && targetSessionId && (err.status === 400 || err.status === 404)) {
            throw err;
          }
        }

        emit("sending", "Dispatching message to Muse gateway...");
        const sendBody: Record<string, unknown> = {
          items: [{ type: "text", text: options.prompt }],
          node_id: dev.nodeId,
          capabilities: {},
          ...(targetSessionId ? { session_id: targetSessionId } : {}),
        };
        const streamId =
          typeof gw.openStreamAndAck === "function"
            ? (
                await gw.openStreamAndAck("chat.stream", {
                  body: sendBody,
                  timeoutMs: 15_000,
                  ackTimeoutMs: 3_000,
                })
              ).streamId
            : await gw.open("chat.stream", { body: sendBody });

        if (targetSessionId) {
          await this.localSessions.recordInteraction({
            sessionId: targetSessionId,
            alias: options.alias,
            title: options.title,
            lastSeq: baselineSeq,
          });
        }

        const shouldWait =
          options.fireAndForget ? false : options.wait !== false;
        const timeoutMs = options.timeoutMs ?? 90_000;

        if (!shouldWait || timeoutMs <= 0) {
          return {
            ok: true,
            sent: true,
            streamId,
            sessionId: targetSessionId,
            alias: options.alias,
            isNewSession,
            waiting: false,
            note: "Request dispatched; inspect history for progress or completion.",
          };
        }

        emit("polling", "Waiting for Muse assistant reply...");
        const deadline = Date.now() + timeoutMs;
        let replyEvent: Record<string, unknown> | null = null;
        let turnEvents: Record<string, unknown>[] = [];

        while (Date.now() < deadline) {
          if (options.signal?.aborted) {
            throw options.signal.reason ?? new Error("Request aborted.");
          }
          try {
            const hist = await gw.callJson<Record<string, unknown>>(
              "chat.history",
              { body: { limit: 15, ...scope } },
            );
            const events = Array.isArray(hist.chat_events)
              ? hist.chat_events
              : [];
            const sorted = events
              .filter((e): e is Record<string, unknown> =>
                Boolean(e && typeof e === "object"),
              )
              .sort(
                (a, b) =>
                  ((a.seq as number) ?? 0) - ((b.seq as number) ?? 0),
              );
            for (const ev of sorted) {
              if (isGenuineAssistantReply(ev, baselineSeq)) {
                replyEvent = ev;
                break;
              }
            }
            if (replyEvent) {
              turnEvents = sorted.filter((ev) => {
                if (ev === replyEvent) return true;
                const seq = typeof ev.seq === "number" ? ev.seq : 0;
                return (
                  seq > baselineSeq &&
                  ev.event_name === "delta.presentation" &&
                  !ev.reply_to_message_id
                );
              });
              break;
            }
          } catch (err) {
            if (
              err instanceof GatewayError &&
              err.status >= 400 &&
              err.status < 500
            ) {
              throw err;
            }
          }
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            await sleepWithAbort(Math.min(3_500, remaining), options.signal);
          }
        }

        if (!replyEvent) {
          return {
            ok: false,
            sent: true,
            streamId,
            sessionId: targetSessionId,
            alias: options.alias,
            isNewSession,
            waiting: true,
            timedOut: true,
            note: `Muse request was dispatched, but no genuine assistant reply arrived within ${Math.round(timeoutMs / 1000)}s.`,
          };
        }

        const reply = mapChatEvent(replyEvent, false);
        if (targetSessionId) {
          if (isNewSession && options.title) {
            await mutateGatewaySession(
              gw,
              "rename",
              targetSessionId,
              options.title,
            ).catch(() => {});
          }
          await this.localSessions.recordInteraction({
            sessionId: targetSessionId,
            alias: options.alias,
            title: options.title,
            lastSeq: reply.seq,
          });
        }

        const mediaUrls = extractMediaUrlsFromTextAndPayload(
          reply.text,
          turnEvents.length > 0 ? turnEvents : replyEvent,
          gw.vmId,
        );
        let downloaded: DownloadedMediaItem[] | undefined;
        let mediaErrors: Array<{ url: string; error: string }> | undefined;
        if (options.saveMedia !== false && mediaUrls.length > 0) {
          emit(
            "downloading",
            `Downloading ${mediaUrls.length} media attachment(s)...`,
          );
          downloaded = [];
          mediaErrors = [];
          for (const u of mediaUrls) {
            try {
              downloaded.push(
                await downloadMuseMediaUrl(this.http, u, {
                  outputDir: options.outputDir,
                  gateway: gw,
                }),
              );
            } catch (err) {
              mediaErrors.push({
                url: u,
                error: err instanceof Error ? err.message : String(err),
              });
            }
          }
        }

        return {
          ok: true,
          sent: true,
          streamId,
          sessionId: targetSessionId,
          alias: options.alias,
          isNewSession,
          waiting: false,
          reply,
          ...(mediaUrls.length > 0 ? { mediaUrls } : {}),
          ...(downloaded && downloaded.length > 0 ? { media: downloaded } : {}),
          ...(mediaErrors && mediaErrors.length > 0 ? { mediaErrors } : {}),
        };
      },
      { idempotent: false },
    );
  }

  async watchEvents(options: {
    maxRecords?: number;
    idleTimeoutMs?: number;
    overallTimeoutMs?: number;
  } = {}): Promise<Record<string, unknown>[]> {
    return this.withGateway((gw) =>
      gw.subscribeJson<Record<string, unknown>>("chat.subscribe", {
        body: { capabilities: {} },
        maxRecords: options.maxRecords ?? 50,
        idleTimeoutMs: options.idleTimeoutMs ?? 8_000,
        overallTimeoutMs: options.overallTimeoutMs ?? 60_000,
      }),
    );
  }

  async startSession(
    title?: string,
    alias?: string,
  ): Promise<{ sessionId: string; alias?: string; raw: unknown }> {
    const started = await this.withGateway(
      (gw) => startGatewaySession(gw, title),
      { idempotent: false },
    );
    if (started.sessionId) {
      await this.localSessions.recordInteraction({
        sessionId: started.sessionId,
        alias,
        title,
      });
    }
    return { ...started, alias };
  }

  async renameSession(idOrAlias: string, title: string): Promise<string> {
    const sessionId = this.localSessions.resolveSessionId(idOrAlias);
    await this.withGateway((gw) =>
      mutateGatewaySession(gw, "rename", sessionId, title),
    );
    await this.localSessions.updateMetadata(sessionId, { title });
    return sessionId;
  }

  async mutateSession(
    op: "pin" | "unpin" | "archive" | "unarchive",
    idOrAlias: string,
  ): Promise<string> {
    const sessionId = this.localSessions.resolveSessionId(idOrAlias);
    await this.withGateway((gw) => mutateGatewaySession(gw, op, sessionId));
    return sessionId;
  }

  async deleteSession(idOrAlias: string): Promise<string> {
    const sessionId = this.localSessions.resolveSessionId(idOrAlias);
    await this.withGateway((gw) => mutateGatewaySession(gw, "delete", sessionId));
    await this.localSessions.remove(sessionId);
    return sessionId;
  }

  async markSeen(idOrAlias: string): Promise<string> {
    const sessionId = this.localSessions.resolveSessionId(idOrAlias);
    await this.withGateway((gw) => markGatewaySeen(gw, sessionId));
    return sessionId;
  }

  async listFeed(limit?: number): Promise<MuseFeedItem[]> {
    return this.withGateway((gw) => listGatewayFeed(gw, limit));
  }

  async getFeedStatus(): Promise<unknown> {
    return this.withGateway((gw) =>
      gw.callJson("feed.status").then(redactSecrets),
    );
  }

  async reactFeedUnit(unitId: string, reaction = "love"): Promise<unknown> {
    return this.withGateway((gw) =>
      gw
        .callJson("feed.unit.reaction", {
          pathParams: { unit_id: unitId },
          body: { reaction },
        })
        .then(redactSecrets),
    );
  }

  async listGoals(limit?: number): Promise<MuseGoalSummary[]> {
    return this.withGateway((gw) => listGatewayGoals(gw, limit));
  }

  async getGoal(id: string): Promise<unknown> {
    return this.withGateway((gw) =>
      gw.callJson("goals.get", { pathParams: { id } }).then(redactSecrets),
    );
  }

  async listIdeaCards(limit?: number): Promise<MuseIdeaCardSummary[]> {
    return this.withGateway((gw) => listGatewayIdeaCards(gw, limit));
  }

  async getIdeaCard(ideaCardId: string): Promise<unknown> {
    return this.withGateway((gw) =>
      gw
        .callJson("api.idea-cards.detail", { pathParams: { ideaCardId } })
        .then(redactSecrets),
    );
  }

  async executeIdeaCard(ideaCardId: string, session?: string): Promise<unknown> {
    const resolved = this.resolveOptionalSessionId(session);
    return this.withGateway(
      (gw) =>
        gw
          .callJson("api.idea-cards.execute", {
            pathParams: { ideaCardId },
            body: {
              ideaCardId,
              mode: "full",
              ...(resolved ? { session_id: resolved } : {}),
            },
          })
          .then(redactSecrets),
      { idempotent: false },
    );
  }

  async listApprovals(): Promise<unknown> {
    return this.withGateway((gw) => listGatewayApprovals(gw));
  }

  async decideApproval(
    approvalId: string,
    decision: "approve" | "deny",
  ): Promise<unknown> {
    return this.withGateway(
      (gw) => decideGatewayApproval(gw, approvalId, decision),
      { idempotent: false },
    );
  }

  isRawEnabled(): boolean {
    const env = process.env.MUSE_ENABLE_RAW ?? process.env.MUSE_MCP_ENABLE_RAW;
    if (env !== undefined) {
      return ["1", "true", "yes", "on"].includes(env.trim().toLowerCase());
    }
    return Boolean(this.deviceConfig.load().enableRaw);
  }

  async rawCall(
    method: string,
    options: {
      body?: unknown;
      pathParams?: Record<string, string | number>;
      queryParams?: Record<string, string | number | boolean | undefined | null>;
      timeoutMs?: number;
      enforceOptIn?: boolean;
    } = {},
  ): Promise<unknown> {
    if (options.enforceOptIn && !this.isRawEnabled()) {
      throw new Error(
        "Raw gateway calls are disabled. Set MUSE_ENABLE_RAW=1 to enable.",
      );
    }
    if (!this.schemaRegistry.getRouteMap().has(method)) {
      throw new Error(`Unknown Muse route "${method}".`);
    }
    return this.withGateway(
      async (gw) => {
        const buf = await gw.request(method, {
          pathParams: options.pathParams,
          body: options.body,
          query: options.queryParams,
          timeoutMs: options.timeoutMs ?? 30_000,
        });
        const text = buf.toString("utf8");
        try {
          return redactSecrets(text ? JSON.parse(text) : {});
        } catch {
          return redactText(text);
        }
      },
      { idempotent: false },
    );
  }
}
