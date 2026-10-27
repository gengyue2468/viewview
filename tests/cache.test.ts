import { describe, expect, test } from "bun:test";
import { cacheTTLFromHeaders, ReadCache } from "../src/lib/cache";

describe("read cache", () => {
  test("expires entries and does not renew TTL on access", () => {
    const cache = new ReadCache(5, 1000, 1000);
    expect(cache.set("a", "value", 100, 1000)).toBe(true);
    expect(cache.get("a", 1099)).toBe("value");
    expect(cache.get("a", 1100)).toBeUndefined();
  });

  test("evicts least recently used entries", () => {
    const cache = new ReadCache(2, 1000, 1000);
    cache.set("a", "1", 100, 0);
    cache.set("b", "2", 100, 0);
    cache.get("a", 1);
    cache.set("c", "3", 100, 1);
    expect(cache.get("a", 2)).toBe("1");
    expect(cache.get("b", 2)).toBeUndefined();
    expect(cache.get("c", 2)).toBe("3");
  });

  test("enforces byte limits and removes expired entries before evicting", () => {
    const cache = new ReadCache(3, 16, 12);
    expect(cache.set("a", "12", 10, 0)).toBe(true);
    expect(cache.set("b", "12", 100, 0)).toBe(true);
    expect(cache.set("large", "content", 100, 0)).toBe(false);
    expect(cache.set("c", "12", 100, 11)).toBe(true);
    expect(cache.get("a", 11)).toBeUndefined();
    expect(cache.get("b", 11)).toBe("12");
    expect(cache.get("c", 11)).toBe("12");
  });

  test("supports deleting an existing entry", () => {
    const cache = new ReadCache(1, 100, 100);
    cache.set("a", "old", 100, 0);
    cache.delete("a");
    expect(cache.get("a", 1)).toBeUndefined();
  });
});

describe("upstream cache policy", () => {
  test("rejects private, no-store, no-cache and varying responses", () => {
    for (const directive of ["private", "no-store", "no-cache", 'private="Set-Cookie"']) {
      expect(cacheTTLFromHeaders({ "Cache-Control": directive }, 60_000)).toBe(0);
    }
    expect(cacheTTLFromHeaders({ Vary: "Cookie" }, 60_000)).toBe(0);
    expect(cacheTTLFromHeaders({ Vary: "*" }, 60_000)).toBe(0);
    expect(cacheTTLFromHeaders({ Vary: "Accept-Encoding" }, 60_000)).toBe(60_000);
  });

  test("bounds TTL using shared max age and age", () => {
    expect(cacheTTLFromHeaders({ "cache-control": "max-age=30", Age: "10" }, 60_000)).toBe(20_000);
    expect(cacheTTLFromHeaders({ "cache-control": "max-age=90, s-maxage=5" }, 60_000)).toBe(5_000);
    expect(cacheTTLFromHeaders({ "cache-control": "max-age=0" }, 60_000)).toBe(0);
    expect(cacheTTLFromHeaders({ "cache-control": "max-age=invalid" }, 60_000)).toBe(0);
    expect(cacheTTLFromHeaders({ "cache-control": "must-revalidate" }, 60_000)).toBe(0);
    expect(cacheTTLFromHeaders({ Expires: "Thu, 01 Jan 1970 00:00:00 GMT" }, 60_000)).toBe(0);
    expect(cacheTTLFromHeaders({}, 60_000)).toBe(60_000);
  });
});
