import * as cheerio from "cheerio";
import { OperationTimeoutError, withTimeout } from "./timeout";

export interface PageMeta {
  siteName: string;
  pageType: string;
  publishedTime: string;
  modifiedTime: string;
  keywords: string;
  section: string;
  canonicalUrl: string;
}

export interface PageSnapshot {
  title: string;
  description: string;
  pageMeta: PageMeta;
  authors: string[];
  html: string;
  text: string;
  actualURL: string;
  hasWebStorage: boolean;
}

export interface SnapshotResult {
  snapshot: PageSnapshot;
  mode: "evaluate" | "cdp-dom";
}

export interface SnapshotView {
  evaluate<T = unknown>(script: string): Promise<T>;
  cdp(method: string, params?: Record<string, unknown>): Promise<unknown>;
  url?: string;
}

export interface CaptureSnapshotOptions {
  fallbackURL: string;
  deadlineAt: number;
  skipEvaluate?: boolean;
  evaluateTimeoutMs?: number;
  cdpTimeoutMs?: number;
  onCdpTimeout?: () => void;
}

const SNAPSHOT_EVALUATE_SCRIPT = `(() => {
  const meta = (selector) =>
    document.querySelector(selector)?.getAttribute("content") || "";

  return {
    title:
      document.title ||
      meta('meta[property="og:title"]') ||
      meta('meta[name="twitter:title"]') ||
      document.querySelector("h1")?.textContent?.trim() ||
      document.querySelector("h2")?.textContent?.trim() ||
      "",
    description:
      meta('meta[name="description"]') ||
      meta('meta[property="og:description"]') ||
      meta('meta[name="twitter:description"]') ||
      document.querySelector("p")?.textContent?.trim() ||
      "",
    pageMeta: {
      siteName:
        meta('meta[property="og:site_name"]') ||
        meta('meta[name="application-name"]'),
      pageType: meta('meta[property="og:type"]'),
      publishedTime:
        meta('meta[property="article:published_time"]') ||
        meta('meta[property="og:published_time"]') ||
        meta('meta[name="pubdate"]'),
      modifiedTime:
        meta('meta[property="article:modified_time"]') ||
        meta('meta[property="og:updated_time"]') ||
        meta('meta[name="lastmod"]'),
      keywords:
        meta('meta[name="keywords"]') ||
        meta('meta[property="article:tag"]'),
      section: meta('meta[property="article:section"]'),
      canonicalUrl:
        document.querySelector('link[rel="canonical"]')?.href || "",
    },
    authors: Array.from(
      document.querySelectorAll(
        'meta[name="author"], meta[property="article:author"]',
      ),
    )
      .map((element) => element.getAttribute("content") || "")
      .filter(Boolean),
    html: document.documentElement?.outerHTML || "",
    text:
      document.body?.innerText ||
      document.documentElement?.innerText ||
      "",
    actualURL: location.href,
    hasWebStorage: (() => {
      try { return localStorage.length > 0 || sessionStorage.length > 0; }
      catch { return true; }
    })(),
  };
})()`;

function resolveCanonicalUrl(rawHref: string, baseURL: string): string {
  if (!rawHref) return "";
  try {
    return new URL(rawHref, baseURL).href;
  } catch {
    return rawHref;
  }
}

export function extractSnapshotFromHTML(
  html: string,
  actualURL: string,
): PageSnapshot {
  const $ = cheerio.load(html);
  const meta = (selector: string) =>
    $(selector).first().attr("content")?.trim() || "";

  const title =
    $("title").first().text().trim() ||
    meta('meta[property="og:title"]') ||
    meta('meta[name="twitter:title"]') ||
    $("h1").first().text().trim() ||
    $("h2").first().text().trim() ||
    "";

  const description =
    meta('meta[name="description"]') ||
    meta('meta[property="og:description"]') ||
    meta('meta[name="twitter:description"]') ||
    $("p").first().text().trim() ||
    "";

  const rawCanonical = $('link[rel="canonical"]').first().attr("href")?.trim() || "";

  const pageMeta: PageMeta = {
    siteName:
      meta('meta[property="og:site_name"]') ||
      meta('meta[name="application-name"]'),
    pageType: meta('meta[property="og:type"]'),
    publishedTime:
      meta('meta[property="article:published_time"]') ||
      meta('meta[property="og:published_time"]') ||
      meta('meta[name="pubdate"]'),
    modifiedTime:
      meta('meta[property="article:modified_time"]') ||
      meta('meta[property="og:updated_time"]') ||
      meta('meta[name="lastmod"]'),
    keywords:
      meta('meta[name="keywords"]') || meta('meta[property="article:tag"]'),
    section: meta('meta[property="article:section"]'),
    canonicalUrl: resolveCanonicalUrl(rawCanonical, actualURL),
  };

  const authors = $('meta[name="author"], meta[property="article:author"]')
    .map((_, element) => $(element).attr("content")?.trim() || "")
    .get()
    .filter(Boolean);

  // Strip non-rendered elements before reading fallback plain text.
  $("script, style, noscript, template").remove();
  const rawText = $("body").text() || $.root().text() || "";
  const text = rawText.replace(/\s+/g, " ").trim();

  return {
    title,
    description,
    pageMeta,
    authors,
    html,
    text,
    actualURL,
    // Conservative default: CDP fallback cannot inspect Web Storage safely.
    hasWebStorage: true,
  };
}

interface CDPDocumentNode {
  nodeId?: number;
  nodeType?: number;
  documentURL?: string;
  children?: CDPDocumentNode[];
}

async function capturePageSnapshotViaCDP(
  view: Pick<SnapshotView, "cdp" | "url">,
  fallbackURL: string,
  timeoutMs: number,
  onTimeout?: () => void,
): Promise<PageSnapshot> {
  return withTimeout(
    (async () => {
      const doc = (await view.cdp("DOM.getDocument", { depth: 1 })) as {
        root?: CDPDocumentNode;
      };
      const root = doc?.root;
      const htmlNode = root?.children?.find((child) => child.nodeType === 1);
      const nodeId = htmlNode?.nodeId ?? root?.nodeId;
      if (typeof nodeId !== "number") {
        throw new Error("CDP DOM root node is unavailable");
      }

      const result = (await view.cdp("DOM.getOuterHTML", { nodeId })) as {
        outerHTML?: unknown;
      };
      if (typeof result?.outerHTML !== "string") {
        throw new Error("CDP DOM outerHTML is unavailable");
      }

      let currentURL = fallbackURL;
      if (typeof root?.documentURL === "string" && root.documentURL) {
        currentURL = root.documentURL;
      } else {
        try {
          if (view.url) currentURL = view.url;
        } catch {
          // Keep fallbackURL
        }
      }

      return extractSnapshotFromHTML(result.outerHTML, currentURL);
    })(),
    timeoutMs,
    "page snapshot (CDP DOM)",
    onTimeout,
  );
}

export async function capturePageSnapshot(
  view: SnapshotView,
  options: CaptureSnapshotOptions,
): Promise<SnapshotResult> {
  const {
    fallbackURL,
    deadlineAt,
    skipEvaluate = false,
    evaluateTimeoutMs = 5_000,
    cdpTimeoutMs = 5_000,
    onCdpTimeout,
  } = options;

  let evaluateError: unknown;

  if (!skipEvaluate) {
    const remaining = deadlineAt - Date.now();
    if (remaining > 0) {
      // Reserve some budget for CDP fallback if remaining time is tight.
      const evalTimeout =
        remaining <= evaluateTimeoutMs + 2_000
          ? Math.max(500, Math.floor(remaining * 0.6))
          : evaluateTimeoutMs;
      try {
        const snapshot = await withTimeout(
          view.evaluate<PageSnapshot>(SNAPSHOT_EVALUATE_SCRIPT),
          evalTimeout,
          "page snapshot",
        );
        return { snapshot, mode: "evaluate" };
      } catch (error) {
        evaluateError = error;
      }
    }
  }

  const remainingForCdp = deadlineAt - Date.now();
  if (remainingForCdp <= 0) {
    if (evaluateError) throw evaluateError;
    throw new OperationTimeoutError("request deadline exceeded during page snapshot");
  }

  try {
    const snapshot = await capturePageSnapshotViaCDP(
      view,
      fallbackURL,
      Math.min(cdpTimeoutMs, remainingForCdp),
      onCdpTimeout,
    );
    return { snapshot, mode: "cdp-dom" };
  } catch (cdpError) {
    throw evaluateError ?? cdpError;
  }
}
