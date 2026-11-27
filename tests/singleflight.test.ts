import { describe, expect, test } from "bun:test";
import { Singleflight, awaitWithAbort } from "../src/lib/singleflight";

describe("singleflight", () => {
  test("shares a single in-flight promise and cleans up on resolve", async () => {
    const sf = new Singleflight<{ cacheable: boolean; text?: string }>();
    const handle = sf.start("k1");

    expect(sf.size).toBe(1);
    const follower = sf.get("k1");
    expect(follower).toBeDefined();

    handle.resolve({ cacheable: true, text: "shared" });

    expect(await follower).toEqual({ cacheable: true, text: "shared" });
    expect(sf.size).toBe(0);
    expect(sf.get("k1")).toBeUndefined();
  });

  test("aborts follower wait without affecting the leader promise", async () => {
    const sf = new Singleflight<string>();
    const handle = sf.start("k2");
    const controller = new AbortController();

    const followerPromise = awaitWithAbort(sf.get("k2")!, controller.signal);
    controller.abort();

    await expect(followerPromise).rejects.toThrow("Request aborted");
    expect(sf.size).toBe(1);

    handle.resolve("done");
    expect(await handle.promise).toBe("done");
    expect(sf.size).toBe(0);
  });
});
