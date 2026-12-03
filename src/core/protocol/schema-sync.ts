import fs from "node:fs";
import path from "node:path";
import { MUSE_ORIGIN } from "../auth/muse-auth.js";
import { getSchemaCachePath, getSchemaOverridesPath } from "../config/paths.js";
import { BrowserHttpClient } from "../transport/http-client.js";
import {
  BASELINE_ROUTES,
  buildRouteMap,
  RouteDefinition,
} from "./routes-baseline.js";

export interface MuseSchema {
  buildLabel: string;
  syncedAt: string;
  source: "baseline" | "bundle-sync";
  routes: RouteDefinition[];
}

export interface SchemaOverrides {
  routes?: RouteDefinition[];
}

const VALID_HTTP = new Set(["GET", "POST", "PATCH", "DELETE", "PUT"]);
const VALID_SERVICES = new Set(["daemon", "sentinel", "vault", "authd"]);

export function extractDeploymentIdFromHtml(html: string): string | null {
  const m = html.match(/data-dpl-id=["'](dpl_[A-Za-z0-9_-]+)["']/);
  return m ? m[1] : null;
}

export function extractChunkUrlsFromHtml(html: string, origin = MUSE_ORIGIN): string[] {
  const urls = new Set<string>();
  const re = /<script[^>]+src=["']([^"']*\/_next\/static\/[^"']+\.js[^"']*)["']/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const raw = m[1];
    try {
      urls.add(new URL(raw, origin).toString());
    } catch {
      // ignore invalid URL
    }
  }
  return [...urls];
}

/**
 * Extracts Muse gateway route table definitions embedded in JS bundles.
 * Handles both unminified (`method: "x", http: "GET", path: "/y"`) and minified
 * (`method:"x",httpMethod:"GET",path:"/y"`) object literals regardless of key order.
 */
export function extractRoutesFromBundleText(jsText: string): RouteDefinition[] {
  const found = new Map<string, RouteDefinition>();
  const objRe = /\{[^{}]{0,360}\bmethod\s*:\s*["']([a-zA-Z0-9_.-]+)["'][^{}]{0,360}\}/g;
  const httpRe = /\b(?:http|httpMethod)\s*:\s*["'](GET|POST|PATCH|DELETE|PUT)["']/;
  const pathRe = /\bpath\s*:\s*["'](\/[^"']+)["']/;
  const serviceRe = /\bservice\s*:\s*["'](daemon|sentinel|vault|authd)["']/;
  const noiseOnlyRe = /\bnoiseOnly\s*:\s*(true|!0)\b/;
  const streamModeRe = /\bstreamMode\s*:\s*["']([^"']+)["']/;
  const responseTypeRe = /\bresponseType\s*:\s*["']([^"']+)["']/;

  let m: RegExpExecArray | null;
  while ((m = objRe.exec(jsText)) !== null) {
    const snippet = m[0];
    const method = m[1];
    const hm = snippet.match(httpRe);
    const pm = snippet.match(pathRe);
    if (!hm || !pm) continue;
    const http = hm[1] as RouteDefinition["http"];
    if (!VALID_HTTP.has(http)) continue;
    const route: RouteDefinition = {
      method,
      http,
      path: pm[1],
    };
    const sm = snippet.match(serviceRe);
    if (sm && VALID_SERVICES.has(sm[1])) {
      route.service = sm[1] as RouteDefinition["service"];
    }
    if (noiseOnlyRe.test(snippet)) {
      route.noiseOnly = true;
    }
    const st = snippet.match(streamModeRe);
    if (st) route.streamMode = st[1];
    const rt = snippet.match(responseTypeRe);
    if (rt) route.responseType = rt[1];
    found.set(method, route);
  }
  return [...found.values()];
}

export class SchemaRegistry {
  private schema: MuseSchema;
  private routeMap: Map<string, RouteDefinition>;

  constructor(
    private readonly cachePath = getSchemaCachePath(),
    private readonly overridesPath = getSchemaOverridesPath(),
  ) {
    this.schema = this.loadInitial();
    this.routeMap = this.buildEffectiveRouteMap();
  }

  private loadInitial(): MuseSchema {
    if (fs.existsSync(this.cachePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.cachePath, "utf8")) as MuseSchema;
        if (
          parsed &&
          typeof parsed.buildLabel === "string" &&
          Array.isArray(parsed.routes) &&
          parsed.routes.length > 0
        ) {
          return parsed;
        }
      } catch {
        // fall through to baseline
      }
    }
    return {
      buildLabel: "baseline",
      syncedAt: new Date(0).toISOString(),
      source: "baseline",
      routes: BASELINE_ROUTES,
    };
  }

  private loadOverrides(): SchemaOverrides {
    if (!fs.existsSync(this.overridesPath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(this.overridesPath, "utf8")) as SchemaOverrides;
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  private buildEffectiveRouteMap(): Map<string, RouteDefinition> {
    const map = buildRouteMap(BASELINE_ROUTES);
    for (const r of this.schema.routes) {
      map.set(r.method, r);
    }
    const overrides = this.loadOverrides();
    if (Array.isArray(overrides.routes)) {
      for (const r of overrides.routes) {
        if (r?.method && r?.http && r?.path) {
          map.set(r.method, r);
        }
      }
    }
    return map;
  }

  private saveCache(): void {
    fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
    const tmp = `${this.cachePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.schema, null, 2), "utf8");
    fs.renameSync(tmp, this.cachePath);
  }

  getSchema(): MuseSchema {
    return this.schema;
  }

  getRouteMap(): Map<string, RouteDefinition> {
    return this.routeMap;
  }

  async syncFromWeb(
    http: BrowserHttpClient,
    options: { force?: boolean; maxChunks?: number } = {},
  ): Promise<MuseSchema> {
    let html = "";
    let ok = false;
    for (const pagePath of ["/home", "/"]) {
      try {
        const res = await http.request(`${MUSE_ORIGIN}${pagePath}`, {
          method: "GET",
          headers: {
            accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          },
          timeoutMs: 20_000,
        });
        const body = await res.text();
        if (res.status >= 200 && res.status < 300 && extractChunkUrlsFromHtml(body).length > 0) {
          html = body;
          ok = true;
          break;
        }
      } catch {
        // try next candidate path
      }
    }
    if (!ok) {
      return this.schema;
    }

    const dplId = extractDeploymentIdFromHtml(html) ?? `ts_${Date.now()}`;
    if (!options.force && this.schema.buildLabel === dplId && this.schema.source === "bundle-sync") {
      return this.schema;
    }

    const chunkUrls = extractChunkUrlsFromHtml(html).slice(0, options.maxChunks ?? 200);
    const merged = buildRouteMap(BASELINE_ROUTES);
    let discoveredCount = 0;

    for (const url of chunkUrls) {
      try {
        const chunkRes = await http.request(url, {
          method: "GET",
          headers: { accept: "*/*" },
          timeoutMs: 15_000,
        });
        if (!chunkRes.ok) {
          chunkRes.dispose();
          continue;
        }
        const js = await chunkRes.text();
        if (!js.includes("chat.stream") && !js.includes("sessions.list") && !js.includes("/api/feed")) {
          continue;
        }
        const extracted = extractRoutesFromBundleText(js);
        for (const r of extracted) {
          merged.set(r.method, r);
          discoveredCount += 1;
        }
      } catch {
        // best-effort chunk scan
      }
    }

    this.schema = {
      buildLabel: dplId,
      syncedAt: new Date().toISOString(),
      source: discoveredCount > 0 ? "bundle-sync" : "baseline",
      routes: [...merged.values()],
    };
    this.routeMap = this.buildEffectiveRouteMap();
    this.saveCache();
    return this.schema;
  }
}
