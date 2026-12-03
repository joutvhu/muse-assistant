import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  CookieStore,
  extractChunkUrlsFromHtml,
  extractDeploymentIdFromHtml,
  extractRoutesFromBundleText,
  isGenuineAssistantReply,
  LocalSessionStore,
  parseCookieImport,
  redactSecrets,
  SchemaRegistry,
} from "../dist/index.js";

test("CookieStore encrypts, reloads, matches domains, and summarizes hatch_sess", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-cookie-test-"));
  try {
    const store = new CookieStore(
      path.join(dir, "cookies.enc.json"),
      path.join(dir, "master.key"),
    );
    const imported = parseCookieImport(
      "# Netscape HTTP Cookie File\n.muse.ai\tTRUE\t/\tTRUE\t0\thatch_sess\tsess-abc\n.example.com\tTRUE\t/\tTRUE\t0\tother\t123\n",
    );
    assert.equal(imported.length, 1);
    assert.equal(imported[0].name, "hatch_sess");

    store.replaceAll(imported);
    const reloaded = new CookieStore(
      path.join(dir, "cookies.enc.json"),
      path.join(dir, "master.key"),
    );
    const summary = reloaded.summarize();
    assert.equal(summary.hasStore, true);
    assert.equal(summary.hasHatchSess, true);
    assert.equal(reloaded.getCookieHeader("https://muse.ai/api/session"), "hatch_sess=sess-abc");

    const jsonImport = parseCookieImport('{"cookies":{"hatch_sess":"xyz","datr":"d1"}}');
    assert.equal(jsonImport.length, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("SchemaRegistry and bundle extractors parse dpl ID, chunk URLs, routes, and overrides", () => {
  const html = `<!DOCTYPE html><html data-dpl-id="dpl_AbCdEf123"><head><script src="/_next/static/chunks/app-123.js"></script></head></html>`;
  assert.equal(extractDeploymentIdFromHtml(html), "dpl_AbCdEf123");
  assert.deepEqual(extractChunkUrlsFromHtml(html), [
    "https://muse.ai/_next/static/chunks/app-123.js",
  ]);

  const bundleJs = `
    const routes = [
      {method:"chat.stream",http:"POST",path:"/chat/stream",noiseOnly:!0,streamMode:"subscription"},
      {method:"egress.approvals",http:"GET",path:"/approvals",service:"sentinel"},
      {method:"sessions.list",httpMethod:"GET",path:"/api/session/list"}
    ];
  `;
  const extracted = extractRoutesFromBundleText(bundleJs);
  assert.equal(extracted.length, 3);
  assert.equal(extracted[0].noiseOnly, true);
  assert.equal(extracted[1].service, "sentinel");
  assert.equal(extracted[2].http, "GET");
  assert.equal(extracted[2].path, "/api/session/list");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-schema-test-"));
  try {
    const overridesPath = path.join(dir, "schema-overrides.json");
    fs.writeFileSync(
      overridesPath,
      JSON.stringify({
        routes: [{ method: "custom.ping", http: "GET", path: "/custom/ping" }],
      }),
      "utf8",
    );
    const reg = new SchemaRegistry(path.join(dir, "schema-cache.json"), overridesPath);
    assert.ok(reg.getRouteMap().has("chat.stream"));
    assert.ok(reg.getRouteMap().has("custom.ping"));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("isGenuineAssistantReply distinguishes genuine replies from proactive pushes and redactSecrets scrubs tokens", () => {
  assert.equal(
    isGenuineAssistantReply(
      {
        seq: 10,
        event_name: "message.assistant",
        reply_to_message_id: "self-push",
        payload: { display_text: "proactive ping" },
      },
      5,
    ),
    false,
  );
  assert.equal(
    isGenuineAssistantReply(
      {
        seq: 10,
        event_name: "message.assistant",
        payload: { display_text: "unfinished", display_text_ready: false },
      },
      5,
    ),
    false,
  );
  assert.equal(
    isGenuineAssistantReply(
      {
        seq: 10,
        event_name: "message.assistant",
        payload: { display_text: "final answer", display_text_ready: true },
      },
      5,
    ),
    true,
  );

  const redacted = redactSecrets({
    access_token: "secret-1",
    note: "Authorization: Bearer topsecret; api_key=abc123",
  });
  assert.equal(redacted.access_token, "[REDACTED]");
  assert.equal(redacted.note.includes("topsecret"), false);
  assert.equal(redacted.note.includes("abc123"), false);
});

test("LocalSessionStore manages unique aliases and resolves IDs", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "muse-sessions-test-"));
  const origHome = process.env.MUSE_ASSISTANT_HOME;
  process.env.MUSE_ASSISTANT_HOME = dir;
  try {
    const store = new LocalSessionStore(path.join(dir, "sessions.json"));
    await store.recordInteraction({ sessionId: "sess-1", alias: "grocery", title: "Grocery" });
    await store.recordInteraction({ sessionId: "sess-2", alias: "grocery", title: "Grocery v2" });
    assert.equal(store.resolveSessionId("grocery"), "sess-2");
    assert.equal(store.get("sess-1")?.alias, undefined);
    await store.remove("sess-2");
    assert.equal(store.resolveSessionId("grocery"), "grocery");
  } finally {
    if (origHome === undefined) delete process.env.MUSE_ASSISTANT_HOME;
    else process.env.MUSE_ASSISTANT_HOME = origHome;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
