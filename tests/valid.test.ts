import { describe, expect, test } from "bun:test";
import {
  isSafeNavigationURL,
  isValidURL,
  normalizeInputURL,
} from "../src/lib/valid";

describe("URL normalization and validation", () => {
  test("normalizes schemes, collapsed slashes, and HTML entities", () => {
    expect(normalizeInputURL("https:/example.com/a?x=1&amp;y=2")).toBe(
      "https://example.com/a?x=1&y=2",
    );
    expect(normalizeInputURL("//example.com/path")).toBe(
      "https://example.com/path",
    );
    expect(normalizeInputURL("example.com/path")).toBe(
      "https://example.com/path",
    );
  });

  test("filters invalid, non-ICANN, static file, API, and image CDN URLs", () => {
    expect(isValidURL("https://example.com/article")).toBe(true);
    expect(isValidURL("https://b23.tv/v1/abc")).toBe(true);
    expect(isValidURL("https://mp.weixin.qq.com/s/abcdefghijklmnop")).toBe(true);

    expect(isValidURL("ftp://example.com/file")).toBe(false);
    expect(isValidURL("https://localhost/test")).toBe(false);
    expect(isValidURL("https://example.com/photo.png")).toBe(false);
    expect(isValidURL("https://example.com/api/v1/data")).toBe(false);
    expect(isValidURL("https://mmbiz.qpic.cn/pic")).toBe(false);
    expect(isValidURL("https://mp.weixin.qq.com/s/short")).toBe(false);
  });

  test("blocks unsafe navigation targets (credentials, custom ports, private IPs)", async () => {
    expect(await isSafeNavigationURL("https://user:pass@example.com/")).toBe(
      false,
    );
    expect(await isSafeNavigationURL("https://example.com:8443/")).toBe(false);
    expect(await isSafeNavigationURL("http://127.0.0.1/")).toBe(false);
    expect(await isSafeNavigationURL("http://10.0.0.1/")).toBe(false);
    expect(await isSafeNavigationURL("http://169.254.169.254/")).toBe(false);
    expect(await isSafeNavigationURL("http://192.168.1.1/")).toBe(false);
    expect(await isSafeNavigationURL("http://[::1]/")).toBe(false);
  });
});
