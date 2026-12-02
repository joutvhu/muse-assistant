import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createMuseMcpServer,
  formatMcpAskResponse,
  formatMcpStatus,
  getPackageVersion,
  MuseAssistantClient,
  MuseGateway,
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
    const fakeGateway = {
      vmId: "vm-test",
      async callJson(method: string) {
        if (method === "sessions.list") {
          return { sessions: [{ session_id: "s1", title: "Side 1", pinned: true, archived: false }] };
        }
        if (method === "chat.unread_count") return { count: 2 };
        if (method === "identity") return { name: "Muse" };
        if (method === "vm.health") return { status: "healthy" };
        if (method === "chat.history") {
          historyCalls += 1;
          if (historyCalls === 1) return { chat_events: [{ seq: 1 }] };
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
            ],
          };
        }
        return {};
      },
      async open() {
        return 11;
      },
      async request() {
        return Buffer.from('{"access_token":"secret","title":"ok"}', "utf8");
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

    const askRes = await client.ask({
      prompt: "Hello Muse",
      session: "s1",
      alias: "side1",
      saveMedia: false,
      timeoutMs: 2000,
    });
    assert.equal(askRes.ok, true);
    assert.equal(askRes.reply?.text, "real answer");
    assert.equal(client.localSessions.resolveSessionId("side1"), "s1");

    const ffRes = await client.ask({
      prompt: "Long job",
      fireAndForget: true,
    });
    assert.equal(ffRes.ok, true);
    assert.equal(ffRes.waiting, false);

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
