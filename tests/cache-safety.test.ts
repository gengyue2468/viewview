import { expect, test } from "bun:test";
import { CacheSafety } from "../src/lib/cache-safety";

function safePage() {
  const safety = new CacheSafety("main");
  safety.request({ frameId: "main", type: "Document", requestId: "1" });
  safety.requestExtraInfo({ requestId: "1", headers: {} });
  safety.response({
    requestId: "1", frameId: "main", type: "Document", hasExtraInfo: true,
    response: { status: 200, url: "https://example.com/", headers: {} },
  });
  safety.responseExtraInfo({ requestId: "1", headers: {} });
  return safety;
}

test("only a verified main-frame success is cacheable", () => {
  const safety = safePage();
  safety.request({ frameId: "iframe", type: "Document", requestId: "2" });
  safety.response({ frameId: "iframe", type: "Document", requestId: "2", response: { status: 403 } });
  expect(safety.ttl("https://example.com/#/route", 60_000)).toBeGreaterThan(59_000);
  expect(safety.ttl("https://example.com/other", 60_000)).toBe(0);
  expect(new CacheSafety("main").ttl("https://example.com/", 60_000)).toBe(0);
});

test("never caches cookies, authorization, set-cookie or redirects", () => {
  const cases = [
    (safety: CacheSafety) => safety.requestExtraInfo({ requestId: "2", headers: { Cookie: "x=1" } }),
    (safety: CacheSafety) => safety.requestExtraInfo({ requestId: "2", headers: { Authorization: "secret" } }),
    (safety: CacheSafety) => safety.responseExtraInfo({ requestId: "2", headers: { "Set-Cookie": "x=1" } }),
    (safety: CacheSafety) => safety.request({ frameId: "main", type: "Document", requestId: "1", redirectResponse: {} }),
  ];
  for (const apply of cases) {
    const safety = safePage();
    apply(safety);
    expect(safety.ttl("https://example.com/", 60_000)).toBe(0);
  }
});

test("honors extra response headers and requires extra information", () => {
  const safety = safePage();
  safety.responseExtraInfo({ requestId: "1", headers: { "Cache-Control": "no-store" } });
  expect(safety.ttl("https://example.com/", 60_000)).toBe(0);

  const missing = new CacheSafety("main");
  missing.request({ frameId: "main", type: "Document", requestId: "1" });
  missing.response({
    frameId: "main", type: "Document", requestId: "1", hasExtraInfo: false,
    response: { status: 200, url: "https://example.com/", headers: {} },
  });
  expect(missing.ttl("https://example.com/", 60_000)).toBe(0);
});
