interface CacheEntry {
  value: string;
  expiresAt: number;
  size: number;
}

/** A bounded, process-local LRU cache. Expired entries are never returned. */
export class ReadCache {
  private entries = new Map<string, CacheEntry>();
  private size = 0;

  constructor(
    private readonly maxEntries: number,
    private readonly maxBytes: number,
    private readonly maxEntryBytes: number,
  ) {}

  get(key: string, now = Date.now()): string | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= now) {
      this.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  set(key: string, value: string, ttlMs: number, now = Date.now()): boolean {
    // Account conservatively for JS strings, including keys and non-ASCII text.
    const size = (key.length + value.length) * 2;
    if (ttlMs <= 0 || size > this.maxEntryBytes || size > this.maxBytes || this.maxEntries <= 0) {
      return false;
    }

    this.delete(key);
    for (const [oldKey, entry] of this.entries) {
      if (entry.expiresAt <= now) this.delete(oldKey);
    }
    while (this.entries.size >= this.maxEntries || this.size + size > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    this.entries.set(key, { value, expiresAt: now + ttlMs, size });
    this.size += size;
    return true;
  }

  delete(key: string) {
    const entry = this.entries.get(key);
    if (entry) {
      this.size -= entry.size;
      this.entries.delete(key);
    }
  }
}

export function cacheTTLFromHeaders(
  headers: Record<string, unknown>,
  defaultTTL: number,
): number {
  const normalized = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), String(value)]),
  );
  const directives = (normalized["cache-control"] ?? "").toLowerCase().split(",");
  if (directives.some((directive) => /^\s*(?:private|no-store|no-cache)\s*(?:=|$)/.test(directive))) {
    return 0;
  }
  // Varying responses require a more complete cache key than we currently have.
  if (normalized.vary && normalized.vary.split(",").some((value) => value.trim().toLowerCase() !== "accept-encoding")) {
    return 0;
  }
  const getMaxAge = (name: string) => {
    const directive = directives.find((value) => new RegExp(`^\\s*${name}\\s*=`).test(value));
    if (!directive) return undefined;
    const match = directive.match(/^\s*(?:s-maxage|max-age)\s*=\s*"?(\d+)"?\s*$/);
    return match ? Number(match[1]) : NaN;
  };
  const maxAge = getMaxAge("s-maxage") ?? getMaxAge("max-age");
  const age = normalized.age === undefined ? 0 : Number(normalized.age);
  if (!Number.isFinite(age) || age < 0) return 0;
  const date = normalized.date === undefined ? undefined : Date.parse(normalized.date);
  if (date !== undefined && !Number.isFinite(date)) return 0;
  const apparentAgeMs = date === undefined ? 0 : Math.max(0, Date.now() - date);
  const currentAgeMs = Math.max(age * 1000, apparentAgeMs);
  if (maxAge !== undefined) {
    if (!Number.isFinite(maxAge)) return 0;
    return Math.max(0, Math.min(defaultTTL, maxAge * 1000 - currentAgeMs));
  }
  if (normalized.expires !== undefined) {
    const expires = Date.parse(normalized.expires);
    if (!Number.isFinite(expires)) return 0;
    const freshnessLifetime = expires - (date ?? Date.now());
    return Math.max(0, Math.min(defaultTTL, freshnessLifetime - currentAgeMs));
  }
  if (directives.some((directive) => /^\s*(?:must-revalidate|proxy-revalidate)\s*$/.test(directive))) return 0;
  return defaultTTL;
}
