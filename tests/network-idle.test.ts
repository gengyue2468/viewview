import { describe, expect, test } from "bun:test";
import { startNetworkIdleTracking } from "../src/lib/network-idle";

function createView() {
  const events = new EventTarget();
  return {
    view: events as unknown as Bun.WebView,
    emit(type: string, data: object) {
      events.dispatchEvent(new MessageEvent(type, { data }));
    },
  };
}

describe("network idle tracking", () => {
  test("counts the quiet time that elapsed before waiting", async () => {
    const { view, emit } = createView();
    const tracker = await startNetworkIdleTracking(view, true);
    try {
      emit("Network.requestWillBeSent", { requestId: "1", type: "Fetch" });
      emit("Network.loadingFinished", { requestId: "1" });
      await Bun.sleep(100);
      const finished = await Promise.race([
        tracker.wait(80, 500).then(() => true),
        Bun.sleep(40).then(() => false),
      ]);
      expect(finished).toBe(true);
    } finally {
      tracker.close();
    }
  });

  test("ignores long-lived requests without resetting the idle timer", async () => {
    const { view, emit } = createView();
    const tracker = await startNetworkIdleTracking(view, true);
    try {
      const result = tracker.wait(40, 500);
      setTimeout(() => emit("Network.requestWillBeSent", {
        requestId: "stream",
        type: "EventSource",
      }), 10);
      const finished = await Promise.race([
        result.then(() => true),
        Bun.sleep(200).then(() => false),
      ]);
      expect(finished).toBe(true);
    } finally {
      tracker.close();
    }
  });

  test("waits for active requests to finish", async () => {
    const { view, emit } = createView();
    const tracker = await startNetworkIdleTracking(view, true);
    try {
      emit("Network.requestWillBeSent", { requestId: "1", type: "Fetch" });
      let settled = false;
      const result = tracker.wait(20, 500).then(() => { settled = true; });
      await Bun.sleep(40);
      expect(settled).toBe(false);
      emit("Network.loadingFinished", { requestId: "1" });
      await result;
      expect(settled).toBe(true);
    } finally {
      tracker.close();
    }
  });

  test("continues after the bounded wait when a request remains active", async () => {
    const { view, emit } = createView();
    const tracker = await startNetworkIdleTracking(view, true);
    try {
      emit("Network.requestWillBeSent", { requestId: "1", type: "Fetch" });
      const result = await Promise.race([
        tracker.wait(20, 50).then(() => true),
        Bun.sleep(200).then(() => false),
      ]);
      expect(result).toBe(true);
    } finally {
      tracker.close();
    }
  });
});
