import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  getBrowserBackend,
  invalidateBrowserBackendCache,
} from "../src/lib/browser";

afterEach(() => {
  mock.restore();
  invalidateBrowserBackendCache();
});

test("development spawns a browser instead of connecting to CDP", async () => {
  const fetchSpy = spyOn(globalThis, "fetch");
  expect(await getBrowserBackend(true)).toEqual({ type: "chrome", url: false });
  expect(fetchSpy).not.toHaveBeenCalled();
});

test("default backend discovers and caches the existing CDP browser", async () => {
  const fetchSpy = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({
        webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/test",
      }),
    )
    .mockResolvedValueOnce(
      Response.json({
        webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/test",
      }),
    );

  expect(await getBrowserBackend(false)).toEqual({
    type: "chrome",
    url: "ws://127.0.0.1:9222/devtools/browser/test",
  });
  expect(await getBrowserBackend(false)).toEqual({
    type: "chrome",
    url: "ws://127.0.0.1:9222/devtools/browser/test",
  });
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(fetchSpy.mock.calls[0]?.[0]).toBe("http://127.0.0.1:9222/json/version");

  invalidateBrowserBackendCache();
  await getBrowserBackend(false);
  expect(fetchSpy).toHaveBeenCalledTimes(2);
});
