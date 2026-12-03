import fs from "node:fs";
import path from "node:path";
import {
  BASELINE_ROUTES,
  BrowserHttpClient,
  CookieStore,
  extractChunkUrlsFromHtml,
  extractDeploymentIdFromHtml,
  extractRoutesFromBundleText,
  fetchAccessToken,
  fetchHatchToken,
  fetchSessionInfo,
  getCookiesPath,
  getMasterKeyPath,
  MuseGateway,
  MUSE_ORIGIN,
  SchemaRegistry,
} from "../../dist/index.js";
import {
  ensureDir,
  LIVE_HOME_DIR,
  makeTimestampSlug,
  REPORTS_DIR,
  writeJsonUtf8,
} from "./paths.mjs";
import { redactObject } from "./redact.mjs";

function printHelp() {
  console.log(`muse-assistant dev-probe doctor (development-only diagnostic tool)

Usage:
  node scripts/dev-probe/doctor.mjs <subcommand>

Subcommands:
  bundle    Fetch live https://muse.ai/ HTML + Next.js chunks and compare extracted
            routes against BASELINE_ROUTES.
  live      Run a 5-layer read-only smoke test using isolated cookies copied into
            tmp/dev-probe/live-home/:
            cookies -> /api/session -> /api/auth/check + /api/hatch/token -> Noise WS -> sessions.list
`);
}

async function runBundleCheck() {
  ensureDir(LIVE_HOME_DIR);
  const srcCookies = getCookiesPath();
  const srcKey = getMasterKeyPath();
  if (fs.existsSync(srcCookies) && fs.existsSync(srcKey)) {
    fs.copyFileSync(srcCookies, path.join(LIVE_HOME_DIR, "cookies.enc.json"));
    fs.copyFileSync(srcKey, path.join(LIVE_HOME_DIR, "master.key"));
  }

  const cookieStore = new CookieStore(
    path.join(LIVE_HOME_DIR, "cookies.enc.json"),
    path.join(LIVE_HOME_DIR, "master.key"),
  );
  const http = new BrowserHttpClient(cookieStore);
  let res = await http.request(`${MUSE_ORIGIN}/home`, {
    method: "GET",
    headers: { accept: "text/html,*/*" },
    timeoutMs: 20_000,
  });
  let html = await res.text();
  if (!res.ok || extractChunkUrlsFromHtml(html).length === 0) {
    res = await http.request(`${MUSE_ORIGIN}/`, {
      method: "GET",
      headers: { accept: "text/html,*/*" },
      timeoutMs: 20_000,
    });
    html = await res.text();
  }
  const dplId = extractDeploymentIdFromHtml(html);
  const chunkUrls = extractChunkUrlsFromHtml(html);

  const baselineMap = new Map(BASELINE_ROUTES.map((r) => [r.method, r]));
  const extractedMap = new Map();
  let scannedChunks = 0;

  for (const url of chunkUrls.slice(0, 200)) {
    const cr = await http.request(url, { method: "GET", headers: { accept: "*/*" }, timeoutMs: 15_000 });
    if (!cr.ok) {
      cr.dispose();
      continue;
    }
    const js = await cr.text();
    scannedChunks += 1;
    for (const route of extractRoutesFromBundleText(js)) {
      extractedMap.set(route.method, route);
    }
  }

  const newlyDiscovered = [...extractedMap.values()].filter((r) => !baselineMap.has(r.method));
  const report = {
    checkedAt: new Date().toISOString(),
    status: res.status,
    dplId,
    chunkCount: chunkUrls.length,
    scannedChunks,
    baselineRouteCount: baselineMap.size,
    extractedRouteCount: extractedMap.size,
    newlyDiscovered: newlyDiscovered.map((r) => r.method),
  };

  const outFile = path.join(REPORTS_DIR, `bundle-${makeTimestampSlug()}.json`);
  writeJsonUtf8(outFile, redactObject(report));
  console.log(JSON.stringify(report, null, 2));
  console.log(`\nReport written: ${outFile}`);
}

async function runLiveCheck() {
  const srcCookies = getCookiesPath();
  const srcKey = getMasterKeyPath();
  if (!fs.existsSync(srcCookies) || !fs.existsSync(srcKey)) {
    console.error("No saved cookies found. Run `muse-assistant auth login` or `auth import` first.");
    process.exit(1);
  }

  ensureDir(LIVE_HOME_DIR);
  fs.copyFileSync(srcCookies, path.join(LIVE_HOME_DIR, "cookies.enc.json"));
  fs.copyFileSync(srcKey, path.join(LIVE_HOME_DIR, "master.key"));
  process.env.MUSE_ASSISTANT_HOME = LIVE_HOME_DIR;

  const cookieStore = new CookieStore(
    path.join(LIVE_HOME_DIR, "cookies.enc.json"),
    path.join(LIVE_HOME_DIR, "master.key"),
  );
  const http = new BrowserHttpClient(cookieStore);
  const schemaRegistry = new SchemaRegistry(
    path.join(LIVE_HOME_DIR, "schema-cache.json"),
  );

  const summary = cookieStore.summarize();
  const session = await fetchSessionInfo(http);
  const auth = await fetchAccessToken(http);
  const hatchToken = await fetchHatchToken(http, auth.accessToken, session.vmId);

  const gw = await MuseGateway.connect({
    vmId: session.vmId,
    hatchToken,
    routes: schemaRegistry.getRouteMap(),
  });
  let sessionCount = 0;
  let health = null;
  try {
    const list = await gw.callJson("sessions.list");
    sessionCount = Array.isArray(list?.sessions) ? list.sessions.length : 0;
    health = await gw.callJson("vm.health").catch((e) => ({ error: e.message }));
  } finally {
    await gw.close();
  }

  const report = redactObject({
    checkedAt: new Date().toISOString(),
    cookies: summary,
    vmId: session.vmId,
    viewerId: auth.viewerId ?? null,
    sessionCount,
    health,
  });

  const outFile = path.join(REPORTS_DIR, `live-${makeTimestampSlug()}.json`);
  writeJsonUtf8(outFile, report);
  console.log(JSON.stringify(report, null, 2));
  console.log(`\nReport written: ${outFile}`);
}

const cmd = process.argv[2];
if (!cmd || cmd === "-h" || cmd === "--help") {
  printHelp();
  process.exit(0);
}

if (cmd === "bundle") {
  await runBundleCheck();
} else if (cmd === "live") {
  await runLiveCheck();
} else {
  console.error(`Unknown subcommand: ${cmd}`);
  printHelp();
  process.exit(1);
}
