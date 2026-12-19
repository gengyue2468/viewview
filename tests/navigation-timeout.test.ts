import { expect, test } from "bun:test";
import { navigateToURL } from "../src/app";
import { OperationTimeoutError } from "../src/lib/timeout";

function stalledView() {
  let closed = false;
  const view = {
    onNavigationFailed: null,
    onNavigated: null,
    navigate: () => new Promise<void>(() => {}),
    close: () => { closed = true; },
  };
  return { view: view as unknown as Bun.WebView, isClosed: () => closed };
}

test("target navigation timeout keeps the view for a partial snapshot", async () => {
  const { view, isClosed } = stalledView();
  expect(await navigateToURL(view, "https://example.com", 20, true)).toBe(true);
  expect(isClosed()).toBe(false);
});

test("setup navigation timeout closes the view", async () => {
  const { view, isClosed } = stalledView();
  await expect(navigateToURL(view, "about:blank", 20)).rejects.toBeInstanceOf(OperationTimeoutError);
  expect(isClosed()).toBe(true);
});
