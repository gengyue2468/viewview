import { afterEach, describe, expect, test } from "bun:test";
import { app } from "../src/index";
import {
  enableStaticAssetBlocking,
  STATIC_ASSET_BLOCK_PATTERNS,
} from "../src/lib/asset-blocker";
import { pluginRegistry } from "../src/plugins";

const originalEnv = {
  ACCESS_TOKEN: Bun.env.ACCESS_TOKEN,
  ALLOW_GET: Bun.env.ALLOW_GET,
  ALLOW_POST: Bun.env.ALLOW_POST,
};

afterEach(() => {
  Bun.env.ACCESS_TOKEN = originalEnv.ACCESS_TOKEN;
  Bun.env.ALLOW_GET = originalEnv.ALLOW_GET;
  Bun.env.ALLOW_POST = originalEnv.ALLOW_POST;
});

describe("plugins and asset blocker", () => {
  test("resolves built-in wechat and bilibili profiles", () => {
    const wechat = pluginRegistry.resolve(
      "https://mp.weixin.qq.com/s/abcdefghijklmnop",
    );
    expect(wechat?.userAgent).toContain("MicroMessenger");
    expect(wechat?.viewport?.mobile).toBe(true);

    const bilibili = pluginRegistry.resolve(
      "https://www.bilibili.com/video/BV1xx411c7mD",
    );
    expect(bilibili?.platform).toBe("Win32");
    expect(bilibili?.viewport?.mobile).toBe(false);

    expect(pluginRegistry.resolve("https://example.com/")).toBeNull();
  });

  test("configures CDP Network.setBlockedURLs with static asset patterns", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    await enableStaticAssetBlocking({
      async cdp(method, params) {
        calls.push({ method, params });
        return {};
      },
    });

    expect(calls).toEqual([
      {
        method: "Network.setBlockedURLs",
        params: { urls: [...STATIC_ASSET_BLOCK_PATTERNS] },
      },
    ]);
  });
});

describe("HTTP routes and validation", () => {
  test("serves health check and intro page", async () => {
    const healthRes = await app.request("/health");
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ status: "ok" });

    const rootRes = await app.request("/");
    expect(rootRes.status).toBe(200);
    expect(await rootRes.text()).toContain("# viewview");
  });

  test("enforces Bearer auth and handles invalid JSON / bad params on POST /read", async () => {
    Bun.env.ACCESS_TOKEN = "secret-token";
    Bun.env.ALLOW_POST = "true";

    const unauth = await app.request("/read", {
      method: "POST",
      body: JSON.stringify({ url: "https://example.com" }),
    });
    expect(unauth.status).toBe(401);

    const badJson = await app.request("/read", {
      method: "POST",
      headers: {
        Authorization: "Bearer secret-token",
        "Content-Type": "application/json",
      },
      body: "{not-json",
    });
    expect(badJson.status).toBe(400);
    expect(await badJson.json()).toEqual({ error: "Invalid JSON body" });

    const arrayBody = await app.request("/read", {
      method: "POST",
      headers: {
        Authorization: "Bearer secret-token",
        "Content-Type": "application/json",
      },
      body: "[]",
    });
    expect(arrayBody.status).toBe(400);

    const badParam = await app.request("/read", {
      method: "POST",
      headers: {
        Authorization: "Bearer secret-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        url: "https://example.com",
        challenge_timeout: -10,
      }),
    });
    expect(badParam.status).toBe(400);
    expect(await badParam.json()).toEqual({ error: "Invalid timeout parameter" });
  });

  test("enforces ALLOW_GET and ALLOW_POST method toggles", async () => {
    Bun.env.ACCESS_TOKEN = "secret-token";
    Bun.env.ALLOW_GET = "false";
    Bun.env.ALLOW_POST = "false";

    expect((await app.request("/read?url=https://example.com")).status).toBe(405);
    expect((await app.request("/https://example.com")).status).toBe(405);
    expect(
      (
        await app.request("/read", {
          method: "POST",
          headers: { Authorization: "Bearer secret-token" },
          body: JSON.stringify({ url: "https://example.com" }),
        })
      ).status,
    ).toBe(405);
  });

  test("rejects malformed URL encoding on legacy GET route", async () => {
    Bun.env.ALLOW_GET = "true";
    const res = await app.request("/%E0%A4%A");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid URL encoding" });
  });
});
