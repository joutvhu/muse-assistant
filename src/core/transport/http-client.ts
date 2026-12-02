import { Impit } from "impit";
import { CookieStore } from "../auth/cookie-store.js";
import { getDefaultBrowserProfile } from "../config/paths.js";

export interface HttpResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
  bytes(): Promise<Uint8Array>;
  dispose(): void;
}

export interface HttpRequestOptions {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  redirect?: "follow" | "manual";
  timeoutMs?: number;
  signal?: AbortSignal;
  preferNativeFetch?: boolean;
}

export class BrowserHttpClient {
  private readonly impit: Impit | null;
  private readonly profile = getDefaultBrowserProfile();

  constructor(private readonly cookieStore: CookieStore) {
    try {
      this.impit = new Impit({
        browser: "chrome",
        ignoreTlsErrors: false,
      });
    } catch {
      this.impit = null;
    }
  }

  get userAgent(): string {
    return this.profile.userAgent;
  }

  get secChUa(): string {
    return this.profile.secChUa;
  }

  getDefaultHeaders(targetUrl: string): Record<string, string> {
    const u = new URL(targetUrl);
    const isMuse = u.hostname === "muse.ai" || u.hostname.endsWith(".muse.ai");
    const headers: Record<string, string> = {
      "user-agent": this.profile.userAgent,
      "accept-language": "en-US,en;q=0.9,vi;q=0.8",
      "sec-ch-ua": this.profile.secChUa,
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform":
        process.platform === "darwin"
          ? '"macOS"'
          : process.platform === "linux"
            ? '"Linux"'
            : '"Windows"',
      origin: "https://muse.ai",
      referer: "https://muse.ai/",
      "sec-fetch-site": isMuse ? "same-origin" : "cross-site",
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "empty",
    };
    return headers;
  }

  async request(
    url: string,
    options: HttpRequestOptions = {},
  ): Promise<HttpResponse> {
    const method = options.method ?? "GET";
    const cookieHeader = this.cookieStore.getCookieHeader(url);
    const headers: Record<string, string> = {
      ...this.getDefaultHeaders(url),
      ...(options.headers ?? {}),
    };
    if (cookieHeader && !headers["cookie"] && !headers["Cookie"]) {
      headers["cookie"] = cookieHeader;
    }

    const controller = new AbortController();
    const externalSignal = options.signal;
    if (externalSignal?.aborted) {
      controller.abort(externalSignal.reason);
    }
    const onExternalAbort = () => controller.abort(externalSignal?.reason);
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });

    const timeoutMs = options.timeoutMs ?? 60_000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();

    const cleanupTimersAndListeners = () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onExternalAbort);
    };

    try {
      const doImpitFetch = () =>
        this.impit!.fetch(url, {
          method,
          headers,
          body: options.body as string | Uint8Array | undefined,
          redirect: options.redirect ?? "follow",
          timeout: timeoutMs,
          signal: controller.signal,
        });
      const doNativeFetch = () =>
        fetch(url, {
          method,
          headers,
          body: options.body as BodyInit | undefined,
          redirect: options.redirect ?? "follow",
          signal: controller.signal,
        });

      let res;
      if (options.preferNativeFetch || !this.impit) {
        try {
          res = await doNativeFetch();
        } catch (nativeErr) {
          if (this.impit && method === "GET" && !controller.signal.aborted) {
            res = await doImpitFetch();
          } else {
            throw nativeErr;
          }
        }
      } else {
        res = await doImpitFetch();
      }

      const setCookies =
        typeof res.headers.getSetCookie === "function"
          ? res.headers.getSetCookie()
          : [];
      if (setCookies.length > 0) {
        await this.cookieStore.applySetCookies(url, setCookies);
      }

      return {
        status: res.status,
        ok: res.ok,
        headers: res.headers,
        body: (res.body as ReadableStream<Uint8Array> | null) ?? null,
        text: async () => {
          try {
            return await res.text();
          } finally {
            cleanupTimersAndListeners();
          }
        },
        bytes: async () => {
          try {
            return new Uint8Array(await res.arrayBuffer());
          } finally {
            cleanupTimersAndListeners();
          }
        },
        dispose: () => {
          cleanupTimersAndListeners();
        },
      };
    } catch (err) {
      cleanupTimersAndListeners();
      throw err;
    }
  }
}
