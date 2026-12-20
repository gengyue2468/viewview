import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { resolvePublicNavigationAddresses } from "./valid";
import { buildFrontmatter, formatMarkdownDocument, formatYamlScalar } from "./frontmatter";

const MAX_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 3;

export class UnsafeMarkdownNavigationError extends Error {
  status = 400;
  constructor() { super("Unsafe navigation target"); }
}

export function isMarkdownContentType(value: string): boolean {
  return /^\s*(?:text\/markdown|text\/x-markdown)\s*(?:;|$)/i.test(value) &&
    (!/charset\s*=/i.test(value) || /charset\s*=\s*"?utf-8"?\s*(?:;|$)/i.test(value));
}

export function formatDirectMarkdown(markdown: string, url: string): string {
  const source = markdown.replace(/^\uFEFF/, "");
  const match = source.match(/^---[ \t]*\r?\n((?:[^\r\n]*(?:\r?\n))*?)---[ \t]*(?:\r?\n|$)/);
  if (match) {
    const metadata = (match[1] ?? "").replace(/\r?\n$/, "");
    const urlField = /^url\s*:/m.test(metadata) ? "" : `${metadata ? "\n" : ""}url: ${formatYamlScalar(url)}`;
    return `---\n${metadata}${urlField}\n---\n\n${source.slice(match[0].length).trimStart()}`;
  }
  return formatMarkdownDocument(buildFrontmatter("", "", null, [], url, false), source);
}

interface RawResponse {
  status: number;
  location?: string;
  contentType: string;
  body: string;
}

export async function requestPinned(url: URL, address: string, family: number, signal: AbortSignal, refresh: boolean): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: "GET",
      headers: { Accept: "text/markdown", "Accept-Encoding": "identity", ...(refresh ? { "Cache-Control": "no-cache" } : {}) },
      signal,
      family,
      lookup: (_hostname, _options, callback) => callback(null, address, family),
    }, (response) => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      const contentType = response.headers["content-type"] ?? "";
      const redirect = status >= 300 && status < 400 && !!location;
      const acceptable = status === 200 && isMarkdownContentType(contentType) &&
        (!response.headers["content-encoding"] || response.headers["content-encoding"] === "identity");
      const chunks: Buffer[] = [];
      let size = 0;
      let oversized = false;
      response.on("data", (chunk: Buffer) => {
        if (!acceptable || oversized) return;
        size += chunk.length;
        if (size > MAX_BYTES) {
          oversized = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      response.on("error", reject);
      response.on("end", () => {
        if (redirect) {
          resolve({ status, location, contentType, body: "" });
          return;
        }
        if (oversized) {
          reject(new Error("Markdown response too large"));
          return;
        }
        if (!acceptable) {
          resolve({ status, contentType, body: "" });
          return;
        }
        try {
          const body = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks));
          resolve({ status, contentType, body });
        } catch (error) {
          reject(error);
        }
      });
    });
    request.on("error", reject);
    request.end();
  });
}

/** Best-effort negotiated Markdown, with DNS pinned independently for every hop. */
export async function fetchDirectMarkdown(target: string, timeoutMs: number, signal?: AbortSignal, refresh = false): Promise<string | null> {
  if (timeoutMs <= 0 || signal?.aborted) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([
      (async () => {
        let current = new URL(target);
        for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
          if (controller.signal.aborted) return null;
          const addresses = await resolvePublicNavigationAddresses(current.href);
          if (controller.signal.aborted) return null;
          if (!addresses.length) throw new UnsafeMarkdownNavigationError();
          const address = addresses[0]!;
          const response = await requestPinned(current, address.address, address.family, controller.signal, refresh);
          if (response.location) {
            if (hop === MAX_REDIRECTS) return null;
            current = new URL(response.location, current);
            continue;
          }
          if (response.status === 200 && isMarkdownContentType(response.contentType) && response.body.trim()) {
            return response.body;
          }
          return null;
        }
        return null;
      })(),
      new Promise<null>((resolve) => controller.signal.addEventListener("abort", () => resolve(null), { once: true })),
    ]);
  } catch (error) {
    if (error instanceof UnsafeMarkdownNavigationError) throw error;
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    controller.abort();
  }
}
