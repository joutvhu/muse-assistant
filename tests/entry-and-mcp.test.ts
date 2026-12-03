import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createMuseMcpServer,
  extractMediaUrlsFromTextAndPayload,
  formatMcpAskResponse,
  formatMcpStatus,
  getPackageVersion,
  MuseAssistantClient,
  MuseGateway,
  resolveGatewayMediaPath,
} from "../dist/index.js";

test("Single entrypoint CLI --version and --help work cleanly", () => {
  const distEntry = path.resolve("dist", "index.js");
  const verRes = spawnSync(process.execPath, [distEntry, "--version"], {
    encoding: "utf8",
  });
  assert.equal(verRes.status, 0);
  assert.equal(verRes.stdout.trim(), getPackageVersion());

  const helpRes = spawnSync(process.execPath, [distEntry, "--help"], {
    encoding: "utf8",
  });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /muse-assistant/);
  assert.match(helpRes.stdout, /\bmcp\b/);
  assert.match(helpRes.stdout, /\bask\b/);
});

test("MuseAssistantClient ask, threads, status, and rawCall gating work with mocked gateway", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-client-test-"));
  const origHome = process.env.MUSE_ASSISTANT_HOME;
  const origVm = process.env.MUSE_VM_ID;
  const origRaw = process.env.MUSE_ENABLE_RAW;
  process.env.MUSE_ASSISTANT_HOME = dir;
  process.env.MUSE_VM_ID = "vm-test";

  try {
    let historyCalls = 0;
    let ackCalls = 0;
    const historyBodies: Array<Record<string, unknown>> = [];
    const sessionListQueries: Array<unknown> = [];
    const fakeGateway = {
      vmId: "vm-test",
      async callJson(method: string, opts?: { query?: Record<string, unknown>; body?: Record<string, unknown> }) {
        if (method === "sessions.list") {
          sessionListQueries.push(opts?.query ?? null);
          if (opts?.query?.view === "archived") {
            return {
              sessions: [{ session_id: "s-arch", title: "Archived 1", pinned: false, archived: true }],
            };
          }
          return { sessions: [{ session_id: "s1", title: "Side 1", pinned: true, archived: false }] };
        }
        if (method === "chat.unread_count") return { count: 2 };
        if (method === "identity") return { name: "Muse" };
        if (method === "vm.health") return { status: "healthy" };
        if (method === "goals.list") {
          return {
            goals: [
              { id: "g1", title: "Goal 1" },
              { id: "g2", title: "Goal 2" },
              { id: "g3", title: "Goal 3" },
            ],
          };
        }
        if (method === "api.idea-cards.list") {
          return {
            sections: [
              {
                title: "Ideas",
                cards: [
                  { id: "i1", title: "Idea 1" },
                  { id: "i2", title: "Idea 2" },
                  { id: "i3", title: "Idea 3" },
                ],
              },
            ],
          };
        }
        if (method === "chat.history") {
          historyCalls += 1;
          historyBodies.push(opts?.body ?? {});
          if (opts?.body?.limit === 2) {
            return { chat_events: [{ seq: 1, event_name: "message.assistant", payload: { display_text: "main" } }] };
          }
          if (historyCalls % 2 === 1) return { chat_events: [{ seq: 1 }] };
          return {
            chat_events: [
              {
                seq: 2,
                event_name: "message.assistant",
                reply_to_message_id: "proactive",
                payload: { display_text: "ignore me" },
              },
              {
                seq: 3,
                event_name: "message.assistant",
                payload: { display_text: "real answer", message_id: "m3" },
              },
              {
                seq: 4,
                event_name: "delta.presentation",
                payload: {
                  data: {
                    images: [
                      {
                        variants: {
                          original: "https://vm-test.metaaivm.com/media/raw/workspace/tour/goals.png",
                        },
                      },
                    ],
                  },
                },
              },
            ],
          };
        }
        return {};
      },
      async openStreamAndAck() {
        ackCalls += 1;
        return { streamId: 11, status: 200 };
      },
      async open() {
        return 11;
      },
      async request() {
        return Buffer.from('{"access_token":"secret","title":"ok"}', "utf8");
      },
      async requestPath(_verb: string, reqPath: string) {
        assert.equal(reqPath, "/media/raw/workspace/tour/goals.png");
        return {
          status: 200,
          headers: [{ key: "content-type", value: "image/png" }],
          body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
        };
      },
      async close() {},
    } as unknown as MuseGateway;

    const client = new MuseAssistantClient({
      authProvider: async () => ({
        accessToken: "test-access",
        hatchToken: "test-hatch",
      }),
      gatewayFactory: async () => fakeGateway,
    });
    client.importCookies("hatch_sess=abc123");

    const st = await client.status();
    assert.equal(st.authenticated, true);
    assert.equal(st.vmId, "vm-test");
    assert.equal(st.gateway?.unreadCount, 2);

    const threads = await client.listThreads();
    assert.equal(threads.length, 1);
    assert.equal(threads[0].sessionId, "s1");

    const allThreads = await client.listThreads({ includeArchived: true });
    assert.equal(allThreads.length, 2);
    assert.deepEqual(
      allThreads.map((t) => t.sessionId),
      ["s1", "s-arch"],
    );
    assert.equal(allThreads[1].archived, true);
    assert.deepEqual(sessionListQueries.slice(-2), [null, { view: "archived" }]);

    const limitedGoals = await client.listGoals(2);
    assert.equal(limitedGoals.length, 2);
    assert.deepEqual(
      limitedGoals.map((g) => g.id),
      ["g1", "g2"],
    );

    const limitedIdeas = await client.listIdeaCards(2);
    assert.equal(limitedIdeas.length, 2);
    assert.deepEqual(
      limitedIdeas.map((i) => i.id),
      ["i1", "i2"],
    );

    const askRes = await client.ask({
      prompt: "Hello Muse",
      session: "s1",
      alias: "side1",
      saveMedia: true,
      outputDir: dir,
      timeoutMs: 2000,
    });
    assert.equal(askRes.ok, true);
    assert.equal(askRes.reply?.text, "real answer");
    assert.equal(client.localSessions.resolveSessionId("side1"), "s1");
    assert.deepEqual(askRes.mediaUrls, [
      "https://vm-test.metaaivm.com/media/raw/workspace/tour/goals.png",
    ]);
    assert.equal(askRes.media?.length, 1);
    assert.equal(askRes.media?.[0]?.bytes, 4);
    assert.ok(fs.existsSync(askRes.media![0].filePath));

    const mainHist = await client.getHistory({ session: "main", limit: 2 });
    assert.equal(mainHist.sessionId, undefined);
    assert.equal(historyBodies.at(-1)?.session_id, undefined);

    assert.equal(
      resolveGatewayMediaPath("https://vm-test.metaaivm.com/media/raw/workspace/a.png?v=1"),
      "/media/raw/workspace/a.png?v=1",
    );
    assert.equal(resolveGatewayMediaPath("https://example.com/a.png"), null);
    assert.deepEqual(
      extractMediaUrlsFromTextAndPayload("", {
        payload: { image_path: "workspace/tour/p.png" },
      }, "vm-test"),
      ["https://vm-test.metaaivm.com/media/raw/workspace/tour/p.png"],
    );

    const ackCountBefore = ackCalls;
    const ffRes = await client.ask({
      prompt: "Long job",
      fireAndForget: true,
    });
    assert.equal(ffRes.ok, true);
    assert.equal(ffRes.waiting, false);
    assert.equal(ackCalls, ackCountBefore + 1);

    delete process.env.MUSE_ENABLE_RAW;
    await assert.rejects(
      () => client.rawCall("feed.list", { enforceOptIn: true }),
      /disabled/i,
    );
    process.env.MUSE_ENABLE_RAW = "1";
    const rawRes = (await client.rawCall("feed.list", {
      enforceOptIn: true,
    })) as Record<string, unknown>;
    assert.equal(rawRes.access_token, "[REDACTED]");
    assert.equal(rawRes.title, "ok");

    await assert.rejects(
      () => client.rawCall("unknown.method", { enforceOptIn: false }),
      /Unknown Muse route/i,
    );

    const deletedId = await client.deleteSession("side1");
    assert.equal(deletedId, "s1");
    assert.equal(client.localSessions.get("s1"), undefined);

    const formatted = formatMcpStatus({
      dataDir: dir,
      nodeId: "node-1",
      vmId: "vm-test",
      cookies: client.cookieStore.summarize(),
      authenticated: true,
      schema: { buildLabel: "baseline", source: "baseline", routeCount: 258 },
      gateway: {
        vmId: "vm-test",
        reachable: true,
        health: { status: "healthy" },
        identity: { name: "Muse" },
        sessionCount: 1,
        unreadCount: 2,
        unread: { count: 2 },
      },
    });
    assert.equal(formatted.authenticated, true);
    assert.equal(formatted.vmId, "vm-test");

    const heavyFormatted = formatMcpStatus({
      dataDir: dir,
      nodeId: "node-1",
      vmId: "vm-test",
      cookies: client.cookieStore.summarize(),
      authenticated: true,
      schema: { buildLabel: "baseline", source: "baseline", routeCount: 258 },
      gateway: {
        vmId: "vm-test",
        reachable: true,
        health: {
          all_healthy: "HEALTHY",
          ws_reachable: true,
          core_loop: { huge: "x".repeat(20_000) },
          resources: {
            cpu_usage_percent: 1.5,
            memory_usage_percent: 22.1,
            disk_usage_percent: 3.4,
            vm_uptime: 500,
            accounting: { huge: "y".repeat(20_000) },
          },
          components: [
            { name: "jarvis", healthy: "ALIVE" },
            { name: "worker", healthy: "DEGRADED", active_state: "failed", message: "boom" },
          ],
          scheduler_loop: { state: "running", tick_stale: false, stages: [1, 2, 3] },
        },
        identity: {
          name: "Muse",
          name_set: false,
          avatar: { video_variants: { idle: "assets/idle.mp4" } },
        },
        sessionCount: 1,
        unreadCount: 2,
        unread: { count: 2 },
      },
    });
    const heavyJson = JSON.stringify(heavyFormatted);
    assert.ok(heavyJson.length < 2000);
    const heavyGw = heavyFormatted.gateway as Record<string, unknown>;
    const heavyHealth = heavyGw.health as Record<string, unknown>;
    assert.equal(heavyHealth.all_healthy, "HEALTHY");
    assert.deepEqual(heavyHealth.components, {
      total: 2,
      unhealthy: [
        { name: "worker", healthy: "DEGRADED", active_state: "failed", message: "boom" },
      ],
    });
    assert.deepEqual(heavyGw.identity, { name: "Muse", name_set: false, hasAvatar: true });

    const askFormatted = formatMcpAskResponse({
      ok: true,
      sent: true,
      streamId: 11,
      sessionId: "s1",
      isNewSession: false,
      waiting: false,
      reply: { seq: 3, text: "real answer" },
    });
    assert.equal(askFormatted.ok, true);
    assert.equal(askFormatted.sessionId, "s1");

    const server = createMuseMcpServer();
    assert.ok(server);
  } finally {
    if (origHome === undefined) delete process.env.MUSE_ASSISTANT_HOME;
    else process.env.MUSE_ASSISTANT_HOME = origHome;
    if (origVm === undefined) delete process.env.MUSE_VM_ID;
    else process.env.MUSE_VM_ID = origVm;
    if (origRaw === undefined) delete process.env.MUSE_ENABLE_RAW;
    else process.env.MUSE_ENABLE_RAW = origRaw;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
