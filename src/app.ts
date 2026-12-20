import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type MiddlewareHandler } from "hono";
import {
  isSafeNavigationURL,
  isValidURL,
  normalizeInputURL,
} from "./lib/valid";
import {
  getBrowserBackend,
  invalidateBrowserBackendCache,
} from "./lib/browser";
import { htmlParser } from "./lib/parser";
import { fetchDirectMarkdown, formatDirectMarkdown } from "./lib/markdown-fetch";
import { ReadCache } from "./lib/cache";
import { CacheSafety } from "./lib/cache-safety";
import {
  startNetworkIdleTracking,
  type NetworkIdleTracker,
} from "./lib/network-idle";
import {
  DEFAULT_CHALLENGE_WAIT_MS,
  FALLBACK_SNAPSHOT_RESERVE_MS,
  isChallengePage,
  waitForChallengeCompletion,
  type ChallengeDiagnostics,
} from "./lib/challenge";
import { capturePageSnapshot } from "./lib/snapshot";
import { waitForContentStability } from "./lib/stability";
import { buildFrontmatter, formatMarkdownDocument } from "./lib/frontmatter";
import { Singleflight, awaitWithAbort } from "./lib/singleflight";
import { enableStaticAssetBlocking } from "./lib/asset-blocker";
import {
  OperationTimeoutError,
  remainingTime,
  withTimeout,
} from "./lib/timeout";

import { pluginRegistry, type BrowserProfile } from "./plugins";

function constantTimeEquals(a: string, b: string): boolean {
  const hashA = createHash("sha256").update(a).digest();
  const hashB = createHash("sha256").update(b).digest();
  return timingSafeEqual(hashA, hashB);
}

const authMiddleware: MiddlewareHandler = async (c, next) => {
  const authorization = c.req.header("Authorization");
  const bearerToken = authorization?.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : undefined;
  const expectedToken = Bun.env.ACCESS_TOKEN;
  if (!expectedToken || !bearerToken || !constantTimeEquals(bearerToken, expectedToken)) {
    return c.json({ error: "咦，你是谁啊？" }, 401);
  }
  await next();
};

const app = new Hono();

const method = {
  allowGet: () => Bun.env.ALLOW_GET === "true",
  allowPost: () => Bun.env.ALLOW_POST === "true",
};

const DEFAULT_REQUEST_TIMEOUT_MS = 480_000;
const MAX_REQUEST_TIMEOUT_MS = 600_000;
const NETWORK_IDLE_MAX_WAIT_MS = 5_000;
export const DEVELOPMENT_BROWSER = process.argv.includes("--dev-browser");

function cacheSetting(name: string, fallback: number, max: number) {
  const raw = Bun.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? Math.min(value, max) : fallback;
}

const CACHE_TTL_MS = cacheSetting("CACHE_TTL_MS", 60_000, 86_400_000);
const readCache = new ReadCache(
  cacheSetting("CACHE_MAX_ENTRIES", 200, 10_000),
  cacheSetting("CACHE_MAX_BYTES", 16 * 1024 * 1024, 256 * 1024 * 1024),
  cacheSetting("CACHE_MAX_ENTRY_BYTES", 512 * 1024, 16 * 1024 * 1024),
);

type FlightOutcome =
  | { cacheable: true; text: string }
  | { cacheable: false };

const inFlightReads = new Singleflight<FlightOutcome>();

const MAX_CONCURRENT_READS = Math.max(
  1,
  Math.min(16, Number(Bun.env.MAX_CONCURRENT_READS) || 2),
);

let activeReads = 0;

function tryAcquireReadSlot() {
  if (activeReads >= MAX_CONCURRENT_READS) return null;
  activeReads++;
  return () => {
    activeReads = Math.max(0, activeReads - 1);
  };
}

interface ReadDiagnostics extends ChallengeDiagnostics {
  startedAt: number;
  phasesMs: Record<string, number>;
  responseStatus?: number;
  responseURL?: string;
  snapshotMode?: "evaluate" | "cdp-dom";
  source?: "markdown";
}

function getErrorStatusCode(error: unknown) {
  if (typeof error !== "object" || error === null) return 500;

  const status = Reflect.get(error, "status");
  if (Number.isInteger(status) && status >= 400 && status <= 599) {
    return status;
  }

  const statusCode = Reflect.get(error, "statusCode");
  if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599) {
    return statusCode;
  }

  return 500;
}

export function parseReadNumber(
  c: any,
  bodyParams: Record<string, unknown> | undefined,
  name: string,
  fallback: number,
  min: number,
  max: number,
  integer = false,
): number | null {
  const bodyRaw = bodyParams?.[name];
  const raw = bodyRaw !== undefined ? bodyRaw : c.req.query(name);
  if (raw === undefined) return fallback;

  if (typeof raw !== "number" && typeof raw !== "string") {
    return null;
  }
  if (typeof raw === "string" && raw.trim() === "") {
    return null;
  }

  const value = Number(raw);
  if (
    !Number.isFinite(value) ||
    value < min ||
    value > max ||
    (integer && !Number.isInteger(value))
  ) {
    return null;
  }

  return value;
}

function getCurrentURL(view: Bun.WebView, fallback: string) {
  try {
    return view.url || fallback;
  } catch {
    return fallback;
  }
}

async function applyBrowserProfile(
  view: Bun.WebView,
  profile: BrowserProfile,
) {
  const userAgentParams: Record<string, unknown> = {
    userAgent: profile.userAgent,
  };
  if (profile.acceptLanguage) userAgentParams.acceptLanguage = profile.acceptLanguage;
  if (profile.platform) userAgentParams.platform = profile.platform;
  if (profile.userAgentMetadata) {
    userAgentParams.userAgentMetadata = profile.userAgentMetadata;
  }
  await view.cdp("Emulation.setUserAgentOverride", userAgentParams);

  if (profile.viewport) {
    const { width, height, ...metrics } = profile.viewport;
    await view.resize(width, height);
    await view.cdp("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: metrics.deviceScaleFactor ?? 1,
      mobile: metrics.mobile ?? false,
      ...(metrics.screenWidth === undefined
        ? {}
        : { screenWidth: metrics.screenWidth }),
      ...(metrics.screenHeight === undefined
        ? {}
        : { screenHeight: metrics.screenHeight }),
    });
  }
}

async function attachNavigationDiagnostics(
  view: Bun.WebView,
  diagnostics: ReadDiagnostics,
) {
  await view.cdp("Network.enable");

  let mainFrameId: string | undefined;
  try {
    const tree = await view.cdp("Page.getFrameTree") as { frameTree?: { frame?: { id?: string } } };
    mainFrameId = tree.frameTree?.frame?.id;
  } catch {
    // Diagnostics may still work, but caching must remain disabled if the main
    // frame cannot be identified reliably.
  }
  const cacheSafety = mainFrameId ? new CacheSafety(mainFrameId) : null;

  const documentRequests = new Set<string>();
  const onRequest = (event: Event) => {
    const data = ((event as MessageEvent).data ?? {}) as {
      requestId?: string;
      type?: string;
      frameId?: string;
      redirectResponse?: unknown;
      request?: { headers?: Record<string, unknown> };
    };
    cacheSafety?.request(data);
    if (data.requestId && data.type === "Document" && (!mainFrameId || data.frameId === mainFrameId)) {
      documentRequests.add(data.requestId);
    }
  };
  const onResponse = (event: Event) => {
    const data = ((event as MessageEvent).data ?? {}) as {
      requestId?: string;
      type?: string;
      frameId?: string;
      hasExtraInfo?: boolean;
      response?: { status?: number; url?: string; headers?: Record<string, unknown> };
    };
    cacheSafety?.response(data);
    if (!data.requestId || !documentRequests.has(data.requestId)) return;
    diagnostics.responseStatus = data.response?.status;
    diagnostics.responseURL = data.response?.url;
  };
  const onRequestExtra = (event: Event) => cacheSafety?.requestExtraInfo((event as MessageEvent).data ?? {});
  const onResponseExtra = (event: Event) => cacheSafety?.responseExtraInfo((event as MessageEvent).data ?? {});

  view.addEventListener("Network.requestWillBeSent", onRequest);
  view.addEventListener("Network.responseReceived", onResponse);
  view.addEventListener("Network.requestWillBeSentExtraInfo", onRequestExtra);
  view.addEventListener("Network.responseReceivedExtraInfo", onResponseExtra);

  return {
    cacheSafety,
    close() {
      view.removeEventListener("Network.requestWillBeSent", onRequest);
      view.removeEventListener("Network.responseReceived", onResponse);
      view.removeEventListener("Network.requestWillBeSentExtraInfo", onRequestExtra);
      view.removeEventListener("Network.responseReceivedExtraInfo", onResponseExtra);
    },
  };
}

function logNavigationDiagnostics(
  targetURL: string,
  finalURL: string,
  diagnostics: ReadDiagnostics,
  partial: boolean,
) {
  const describeURL = (value: string) => {
    try {
      const url = new URL(value);
      return `${url.origin}${url.pathname}`;
    } catch {
      return "unknown";
    }
  };

  console.info(
    "[read]",
    JSON.stringify({
      target: describeURL(targetURL),
      final: describeURL(finalURL),
      status: diagnostics.responseStatus ?? null,
      challengeMs:
        diagnostics.challengeDetectedAt && diagnostics.challengeCompletedAt
          ? diagnostics.challengeCompletedAt - diagnostics.challengeDetectedAt
          : null,
      challengeFallback: diagnostics.challengeFallback ?? false,
      challengeFallbackReason: diagnostics.challengeFallbackReason ?? null,
      snapshotMode: diagnostics.snapshotMode ?? null,
      source: diagnostics.source ?? "browser",
      partial,
      phasesMs: diagnostics.phasesMs,
      durationMs: Date.now() - diagnostics.startedAt,
    }),
  );
}

export async function navigateToURL(
  view: Bun.WebView,
  target: string,
  timeoutMs: number,
  preserveOnTimeout = false,
): Promise<boolean> {
  let navFailed: Error | null = null;

  view.onNavigationFailed = (err) => {
    navFailed = err;
  };
  try {
    await withTimeout(view.navigate(target), timeoutMs, "navigate", () => {
      // WebView has no abort signal. Closing the view prevents a timed-out
      // navigation from racing with later operations on the same target.
      if (!preserveOnTimeout) view.close();
    });
  } catch (error) {
    if (error instanceof OperationTimeoutError) {
      if (preserveOnTimeout) return true;
      throw error;
    }
    const failure = navFailed as Error | null;
    if (failure) {
      console.warn(`Navigate to ${target} failed: ${failure.message}`);
    } else {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`Navigate to ${target} failed: ${message}`);
    }
    return true;
  } finally {
    view.onNavigated = null;
    view.onNavigationFailed = null;
  }

  return false;
}

async function readPage(
  c: any,
  url: unknown,
  bodyParams?: Record<string, unknown>,
) {
  const requestStartedAt = Date.now();
  let phaseStartedAt = performance.now();
  const phasesMs: Record<string, number> = {};
  const recordPhase = (name: string) => {
    const now = performance.now();
    phasesMs[name] = Math.round(now - phaseStartedAt);
    phaseStartedAt = now;
  };

  if (typeof url !== "string" || !url) {
    return c.json({ error: "似乎没看到 URL" }, 400);
  }

  const normalizedUrl = normalizeInputURL(url);

  if (!isValidURL(normalizedUrl)) {
    return c.json({ error: "URL 无效欸" }, 400);
  }

  const navigateMs = parseReadNumber(c, bodyParams, "navigate_timeout", 60000, 1000, 120000);
  const maxWaitMs = parseReadNumber(c, bodyParams, "max_wait", 60000, 1000, 300000);
  const stableWindowMs = parseReadNumber(c, bodyParams, "stable_window", 200, 50, 5000);
  const requestTimeoutMs = parseReadNumber(
    c,
    bodyParams,
    "request_timeout",
    DEFAULT_REQUEST_TIMEOUT_MS,
    1000,
    MAX_REQUEST_TIMEOUT_MS,
  );
  const challengeTimeoutMs = parseReadNumber(
    c,
    bodyParams,
    "challenge_timeout",
    DEFAULT_CHALLENGE_WAIT_MS,
    0,
    DEFAULT_CHALLENGE_WAIT_MS,
  );
  const stableThreshold = parseReadNumber(
    c,
    bodyParams,
    "stable_threshold",
    3,
    1,
    20,
    true,
  );

  if (
    navigateMs === null ||
    maxWaitMs === null ||
    stableWindowMs === null ||
    requestTimeoutMs === null ||
    challengeTimeoutMs === null ||
    stableThreshold === null
  ) {
    return c.json({ error: "Invalid timeout parameter" }, 400);
  }

  const deadlineAt = requestStartedAt + requestTimeoutMs;
  const timeoutResponse = () => {
    c.header("Cache-Control", "no-store");
    c.header("X-Read-Partial", "true");
    return c.text(formatMarkdownDocument(
      buildFrontmatter("抓取未完成", "", null, [], normalizedUrl, true),
      "抓取超时，未能获取页面内容，请稍后重试。",
    ));
  };
  try {
    if (!(await withTimeout(
      isSafeNavigationURL(normalizedUrl),
      remainingTime(deadlineAt, requestTimeoutMs, "URL validation"),
      "URL validation",
    ))) {
      return c.json({ error: "Unsafe URL" }, 400);
    }
  } catch (error) {
    if (error instanceof OperationTimeoutError) return timeoutResponse();
    throw error;
  }
  recordPhase("validate");

  const requestSignal = c.req.raw.signal as AbortSignal;
  const requestCacheControl = (c.req.header("Cache-Control") || "").toLowerCase();
  const noStore = /(?:^|,)\s*no-store\s*(?:,|$)/.test(requestCacheControl);
  const forceRefresh = (c.req.header("X-No-Cache") || "").toLowerCase() === "true" ||
    /(?:^|,)\s*no-cache\s*(?:,|$)/.test(requestCacheControl);
  const hasClientSecrets = !!c.req.header("Cookie") ||
    (c.req.method === "GET" && !!c.req.header("Authorization"));
  const useCache = CACHE_TTL_MS > 0 && !noStore && !hasClientSecrets;
  const directMarkdown = c.req.header("X-Read-Engine")?.toLowerCase() !== "browser" &&
    !new URL(normalizedUrl).hash &&
    !(Bun.env.ENABLE_UA_OVERRIDE !== "false" && pluginRegistry.resolve(normalizedUrl));
  const cacheKey = JSON.stringify([
    c.req.method === "POST" ? "authenticated" : "public",
    normalizedUrl,
    navigateMs,
    maxWaitMs,
    stableWindowMs,
    stableThreshold,
    requestTimeoutMs,
    challengeTimeoutMs,
    directMarkdown,
  ]);
  c.header("Cache-Control", "no-store");

  if (useCache && !forceRefresh) {
    const cached = readCache.get(cacheKey);
    if (cached !== undefined) {
      c.header("X-Cache", "HIT");
      return c.text(cached);
    }

    const existingFlight = inFlightReads.get(cacheKey);
    if (existingFlight) {
      try {
        const outcome = await withTimeout(
          awaitWithAbort(existingFlight, requestSignal),
          remainingTime(deadlineAt, requestTimeoutMs, "shared read"),
          "shared read",
        );
        if (outcome.cacheable) {
          c.header("X-Cache", "HIT");
          return c.text(outcome.text);
        }
      } catch {
        if (requestSignal.aborted) {
          return c.json({ error: "抓取页面失败", message: "Request aborted" }, 499);
        }
        if (Date.now() >= deadlineAt) return timeoutResponse();
        // Leader failed or aborted; fall through and perform an independent read.
      }
    }
  }
  if (useCache && forceRefresh) readCache.delete(cacheKey);
  c.header("X-Cache", useCache && !forceRefresh ? "MISS" : "BYPASS");

  const releaseReadSlot = tryAcquireReadSlot();
  if (!releaseReadSlot) {
    c.header("Retry-After", "5");
    return c.json({ error: "Too many reads in progress" }, 429);
  }

  const flight = useCache && !forceRefresh ? inFlightReads.start(cacheKey) : null;
  const diagnostics: ReadDiagnostics = { startedAt: requestStartedAt, phasesMs };
  let sharedResultText: string | null = null;

  try {
    let partial = false;
    let evaluateBlocked = false;

    if (directMarkdown) {
      const budget = Math.max(0, Math.min(7000, Math.floor((deadlineAt - Date.now()) / 3)));
      const markdown = await fetchDirectMarkdown(normalizedUrl, budget, requestSignal, forceRefresh);
      recordPhase("markdownFetch");
      if (requestSignal.aborted) throw new Error("Request aborted");
      if (markdown !== null && !isChallengePage({
        title: "",
        text: markdown.slice(0, 4000),
        textLength: markdown.length,
        url: normalizedUrl,
        readyState: "complete",
      }, 200)) {
        c.header("X-Read-Source", "markdown");
        diagnostics.responseStatus = 200;
        diagnostics.source = "markdown";
        logNavigationDiagnostics(normalizedUrl, normalizedUrl, diagnostics, false);
        return c.text(formatDirectMarkdown(markdown, normalizedUrl));
      }
    }

    c.header("X-Read-Source", "browser");
    const backend = await withTimeout(
      getBrowserBackend(DEVELOPMENT_BROWSER),
      remainingTime(deadlineAt, 5000, "browser connection"),
      "browser connection",
    );
    let view: Bun.WebView;
    try {
      view = new Bun.WebView({
        backend,
        headless: true,
      });
    } catch (error) {
      if (!DEVELOPMENT_BROWSER) invalidateBrowserBackendCache();
      throw error;
    }
    recordPhase("browserConnection");
    const onRequestAbort = () => view.close();
    let navigationDiagnostics: Awaited<ReturnType<typeof attachNavigationDiagnostics>> | null = null;
    let networkIdleTracker: NetworkIdleTracker | null = null;

    requestSignal.addEventListener("abort", onRequestAbort, { once: true });

    try {
      if (
        await navigateToURL(
          view,
          "about:blank",
          remainingTime(deadlineAt, 5000, "about:blank"),
        )
      ) {
        partial = true;
      }

      if (Bun.env.ENABLE_UA_OVERRIDE !== "false") {
        const matchedUA = pluginRegistry.resolve(normalizedUrl);
        if (matchedUA) {
          await withTimeout(
            applyBrowserProfile(view, matchedUA),
            remainingTime(deadlineAt, 10000, "browser profile"),
            "browser profile",
            () => view.close(),
          );
        }
      }

      navigationDiagnostics = await withTimeout(
        attachNavigationDiagnostics(view, diagnostics),
        remainingTime(deadlineAt, 5000, "navigation diagnostics"),
        "navigation diagnostics",
        () => view.close(),
      );
      networkIdleTracker = await withTimeout(
        startNetworkIdleTracking(view, true),
        remainingTime(deadlineAt, 5000, "network tracking"),
        "network tracking",
        () => view.close(),
      );
      if (Bun.env.BLOCK_STATIC_ASSETS === "true") {
        await withTimeout(
          enableStaticAssetBlocking(view),
          remainingTime(deadlineAt, 5000, "asset blocking"),
          "asset blocking",
          () => view.close(),
        );
      }
      if (forceRefresh) {
        await withTimeout(
          (async () => {
            await view.cdp("Network.setCacheDisabled", { cacheDisabled: true });
            await view.cdp("Network.setBypassServiceWorker", { bypass: true });
          })(),
          remainingTime(deadlineAt, 5000, "cache bypass"),
          "cache bypass",
          () => view.close(),
        );
      }
      recordPhase("browserSetup");

      const navigationBudget = Math.max(1, Math.min(
        navigateMs,
        deadlineAt - Date.now() - Math.min(FALLBACK_SNAPSHOT_RESERVE_MS, Math.floor(requestTimeoutMs / 3)),
      ));
      const navigationPartial = await navigateToURL(
        view,
        normalizedUrl,
        remainingTime(deadlineAt, navigationBudget, "navigation"),
        true,
      );
      if (navigationPartial) {
        partial = true;
      }
      recordPhase("navigate");

      const firstFinalURL = getCurrentURL(view, normalizedUrl);
      if (
        /^https?:\/\//i.test(firstFinalURL) &&
        !(await withTimeout(isSafeNavigationURL(firstFinalURL), remainingTime(deadlineAt, 5000, "redirect validation"), "redirect validation"))
      ) {
        throw new Error("Unsafe navigation target");
      }

      const challengeResult = navigationPartial
        ? { status: "fallback" as const, evaluateBlocked: false }
        : await waitForChallengeCompletion(view, {
            maxWaitMs: challengeTimeoutMs,
            deadlineAt,
            diagnostics,
            getResponseStatus: () => diagnostics.responseStatus,
            signal: requestSignal,
          });
      recordPhase("challengeAndValidation");
      const challengeFinalURL = getCurrentURL(view, normalizedUrl);
      if (
        /^https?:\/\//i.test(challengeFinalURL) &&
        !(await withTimeout(isSafeNavigationURL(challengeFinalURL), remainingTime(deadlineAt, 5000, "redirect validation"), "redirect validation"))
      ) {
        throw new Error("Unsafe navigation target");
      }

      evaluateBlocked = challengeResult.evaluateBlocked;
      const challengeFallback = challengeResult.status === "fallback";
      if (challengeFallback) {
        partial = true;
      } else {
        const snapshotReserve = Math.min(
          FALLBACK_SNAPSHOT_RESERVE_MS,
          Math.floor(Math.max(0, deadlineAt - Date.now()) / 2),
        );
        const availableForIdle = Math.max(
          0,
          deadlineAt - Date.now() - snapshotReserve,
        );
        const networkIdleWaitMs = Math.min(
          maxWaitMs,
          NETWORK_IDLE_MAX_WAIT_MS,
          availableForIdle,
        );
        if (networkIdleWaitMs > 0) {
          await networkIdleTracker!.wait(stableWindowMs, networkIdleWaitMs);
        }
        recordPhase("networkIdleAndValidation");

        const stabilityResult = await waitForContentStability(view, {
          maxWaitMs,
          stableWindowMs,
          stableThreshold,
          deadlineAt,
          signal: requestSignal,
        });
        if (stabilityResult.partial) partial = true;
        if (stabilityResult.evaluateBlocked) evaluateBlocked = true;
        recordPhase("contentStability");
      }

      const snapshotResult = await capturePageSnapshot(view, {
        fallbackURL: challengeFinalURL,
        deadlineAt,
        skipEvaluate: evaluateBlocked,
        onCdpTimeout: () => view.close(),
      });
      const pageSnapshot = snapshotResult.snapshot;
      diagnostics.snapshotMode = snapshotResult.mode;
      if (snapshotResult.mode === "cdp-dom") {
        partial = true;
      }
      if (partial && (!/^https?:\/\//i.test(pageSnapshot.actualURL) ||
        (!pageSnapshot.text.trim() && !pageSnapshot.html.trim()))) {
        return timeoutResponse();
      }
      recordPhase("snapshot");

      if (
        /^https?:\/\//i.test(pageSnapshot.actualURL) &&
        pageSnapshot.actualURL !== challengeFinalURL &&
        !(await withTimeout(isSafeNavigationURL(pageSnapshot.actualURL), remainingTime(deadlineAt, 5000, "snapshot URL validation"), "snapshot URL validation"))
      ) {
        throw new Error("Unsafe navigation target");
      }

      const { title, description, pageMeta, authors, html, text } = pageSnapshot;
      const snapshotIsChallenge = isChallengePage(
        {
          title,
          text: text.slice(0, 4000),
          textLength: text.trim().length,
          url: pageSnapshot.actualURL,
          readyState: "complete",
        },
        diagnostics.responseStatus,
      );
      const challengeDetected = !!diagnostics.challengeDetectedAt || snapshotIsChallenge;
      if (challengeDetected) partial = true;

      /*
       * All page data is collected in one snapshot call so metadata and HTML
       * describe the same DOM state and cannot overlap on the WebView slot.
       */

      const oversized = html.length > 2_000_000 || text.length > 500_000;
      if (oversized) partial = true;
      const rawText = oversized
        ? text.slice(0, 500_000) || "页面内容过大，无法安全提取正文。"
        : (await htmlParser(pageSnapshot.actualURL || normalizedUrl, html)) || text;
      recordPhase("parse");
      const frontmatter = buildFrontmatter(
        title,
        description,
        pageMeta,
        authors,
        normalizedUrl,
        partial,
      );
      if (challengeDetected) frontmatter.push("reason: challenge");

      const finalText = formatMarkdownDocument(frontmatter, rawText);
      if (partial) c.header("X-Read-Partial", "true");

      if (useCache && !partial && !diagnostics.challengeDetectedAt && !snapshotIsChallenge && !pageSnapshot.hasWebStorage) {
        const ttl = navigationDiagnostics?.cacheSafety?.ttl(pageSnapshot.actualURL, CACHE_TTL_MS) ?? 0;
        if (ttl > 0) {
          try {
            const hasDatabases = await withTimeout(
              view.evaluate<boolean>(`(async () => {
                try {
                  if (!indexedDB.databases) return true;
                  return (await indexedDB.databases()).length > 0;
                } catch { return true; }
              })()`),
              remainingTime(deadlineAt, 1000, "cache storage check"),
              "cache storage check",
            );
            if (hasDatabases === false) {
              const result = await withTimeout(
                view.cdp("Network.getCookies", { urls: [pageSnapshot.actualURL] }) as Promise<{ cookies?: unknown[] }>,
                remainingTime(deadlineAt, 1000, "cache cookie check"),
                "cache cookie check",
              );
              if (Array.isArray(result.cookies) && result.cookies.length === 0) {
                const finalTTL = navigationDiagnostics?.cacheSafety?.ttl(pageSnapshot.actualURL, CACHE_TTL_MS) ?? 0;
                if (finalTTL > 0 && readCache.set(cacheKey, finalText, finalTTL)) {
                  sharedResultText = finalText;
                }
              }
            }
          } catch {
            // An uncertain cache policy must not prevent returning a valid read.
          }
        }
      }

      return c.text(finalText);
    } finally {
      networkIdleTracker?.close();
      navigationDiagnostics?.close();
      requestSignal.removeEventListener("abort", onRequestAbort);
      const finalURL = getCurrentURL(view, normalizedUrl);
      logNavigationDiagnostics(normalizedUrl, finalURL, diagnostics, partial);
      view.close();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (error instanceof OperationTimeoutError && !requestSignal.aborted) {
      return timeoutResponse();
    }
    return c.json(
      { error: "抓取页面失败", message },
      getErrorStatusCode(error),
    );
  } finally {
    if (flight) {
      flight.resolve(
        sharedResultText !== null
          ? { cacheable: true, text: sharedResultText }
          : { cacheable: false },
      );
    }
    releaseReadSlot();
  }
}

app.get("/", (c) => {
  const allowGet = method.allowGet();
  const allowPost = method.allowPost();
  const getMethodIntro = allowGet ? "GET /:url" : null;
  const postMethodIntro = allowPost
    ? 'POST /read with JSON body { "url": "..." }'
    : null;

  const endpoints = [getMethodIntro, postMethodIntro].filter(Boolean);

  return c.text(`# viewview

## Usage:

${endpoints.map((e) => `- ${e}`).join("\n")}

## Response:

- Content-Type: text/plain
- Body: Markdown text with frontmatter containing metadata like title, description, authors, etc.

## Example:

${allowGet ? "- GET /https://example.com" : ""}
${allowPost ? '- POST /read with body { "url": "https://example.com" }' : ""}

## Health Check:

- GET /health

[View on GitHub](https://github.com/gengyue2468/viewview)
`);
});

app.get("/health", (c) => {
  return c.json({ status: "ok" });
});

const SERVICE_QUERY_PARAMS = new Set([
  "navigate_timeout",
  "max_wait",
  "stable_window",
  "stable_threshold",
  "request_timeout",
  "challenge_timeout",
]);

export function getLegacyGetURL(c: any): string {
  const target = decodeURIComponent(c.req.path.slice(1));
  const requestURL = new URL(c.req.url);
  const targetParams = new URLSearchParams();

  requestURL.searchParams.forEach((value, key) => {
    if (!SERVICE_QUERY_PARAMS.has(key)) targetParams.append(key, value);
  });

  if (!targetParams.size) return target;
  return `${target}${target.includes("?") ? "&" : "?"}${targetParams}`;
}

export function getExplicitGetURL(c: any): string {
  const target = c.req.query("url") || "";
  const requestURL = new URL(c.req.url);
  const targetParams = new URLSearchParams();

  requestURL.searchParams.forEach((value, key) => {
    if (key !== "url" && !SERVICE_QUERY_PARAMS.has(key)) {
      targetParams.append(key, value);
    }
  });

  if (!targetParams.size) return target;
  return `${target}${target.includes("?") ? "&" : "?"}${targetParams}`;
}

app.get("/read", async (c) => {
  if (!method.allowGet()) {
    return c.json({ error: "Method Not Allowed" }, 405);
  }
  return readPage(c, getExplicitGetURL(c));
});

app.get("/*", (c) => {
  if (!method.allowGet()) {
    return c.json({ error: "Method Not Allowed" }, 405);
  }

  try {
    return readPage(c, getLegacyGetURL(c));
  } catch {
    return c.json({ error: "Invalid URL encoding" }, 400);
  }
});

app.post("/read", authMiddleware, async (c) => {
  if (!method.allowPost()) {
    return c.json({ error: "Method Not Allowed" }, 405);
  }

  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return c.json({ error: "Invalid JSON body" }, 400);
  }

  const params = body as Record<string, unknown>;
  return readPage(c, params.url, params);
});

export { app };
