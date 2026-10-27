import { cacheTTLFromHeaders } from "./cache";

type Headers = Record<string, unknown>;

function hasHeader(headers: Headers | undefined, name: string): boolean {
  return !!headers && Object.keys(headers).some((key) => key.toLowerCase() === name);
}

function prohibitsStorage(headers: Headers | undefined): boolean {
  if (!headers) return false;
  const value = Object.entries(headers).find(([key]) => key.toLowerCase() === "cache-control")?.[1];
  return typeof value === "string" && value.split(",").some(
    (directive) => /^\s*(?:private|no-store|no-cache)\s*(?:=|$)/i.test(directive),
  );
}

/** Track enough CDP information to avoid caching uncertain or private pages. */
export class CacheSafety {
  private mainRequestId?: string;
  private mainStatus?: number;
  private mainURL?: string;
  private mainHeaders?: Headers;
  private mainReceivedAt = 0;
  private mainHasExtraInfo = false;
  private requestExtra = new Set<string>();
  private expectedExtra = new Set<string>();
  private responseExtra = new Map<string, Headers>();
  private unsafe = false;

  constructor(private readonly mainFrameId: string) {}

  request(data: {
    requestId?: string;
    frameId?: string;
    type?: string;
    redirectResponse?: unknown;
    request?: { headers?: Headers };
  }) {
    if (hasHeader(data.request?.headers, "authorization") || hasHeader(data.request?.headers, "cookie")) {
      this.unsafe = true;
    }
    if (data.type === "Document" && data.frameId === this.mainFrameId && data.requestId) {
      if (data.redirectResponse || (this.mainRequestId && this.mainRequestId !== data.requestId)) {
        this.unsafe = true;
      }
      this.mainRequestId = data.requestId;
    }
  }

  requestExtraInfo(data: { requestId?: string; headers?: Headers; associatedCookies?: unknown[] }) {
    if (data.requestId) this.requestExtra.add(data.requestId);
    if (hasHeader(data.headers, "authorization") || hasHeader(data.headers, "cookie") || data.associatedCookies?.length) {
      this.unsafe = true;
    }
  }

  response(data: {
    requestId?: string;
    frameId?: string;
    type?: string;
    hasExtraInfo?: boolean;
    response?: { status?: number; url?: string; headers?: Headers };
  }) {
    if (data.requestId && data.hasExtraInfo) this.expectedExtra.add(data.requestId);
    if (prohibitsStorage(data.response?.headers)) this.unsafe = true;
    if (data.type !== "Document" || data.frameId !== this.mainFrameId || data.requestId !== this.mainRequestId) return;
    this.mainStatus = data.response?.status;
    this.mainURL = data.response?.url;
    this.mainHeaders = data.response?.headers;
    this.mainHasExtraInfo = data.hasExtraInfo === true;
    this.mainReceivedAt = Date.now();
  }

  responseExtraInfo(data: { requestId?: string; headers?: Headers }) {
    if (hasHeader(data.headers, "set-cookie") || prohibitsStorage(data.headers)) this.unsafe = true;
    if (data.requestId && data.headers) this.responseExtra.set(data.requestId, data.headers);
  }

  ttl(finalURL: string, maxTTL: number): number {
    if (this.unsafe || !this.mainRequestId || this.mainStatus !== 200 || !this.mainURL || !this.mainHeaders ||
      !this.mainHasExtraInfo || !this.requestExtra.has(this.mainRequestId)) return 0;
    for (const id of this.expectedExtra) {
      if (!this.requestExtra.has(id) || !this.responseExtra.has(id)) return 0;
    }
    const extraHeaders = this.responseExtra.get(this.mainRequestId);
    if (!extraHeaders) return 0;
    try {
      const responseURL = new URL(this.mainURL);
      const currentURL = new URL(finalURL);
      responseURL.hash = "";
      currentURL.hash = "";
      if (responseURL.href !== currentURL.href) return 0;
    } catch {
      return 0;
    }
    return Math.max(0, Math.min(
      cacheTTLFromHeaders(this.mainHeaders, maxTTL),
      cacheTTLFromHeaders(extraHeaders, maxTTL),
    ) - Math.max(0, Date.now() - this.mainReceivedAt));
  }
}
