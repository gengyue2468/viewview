import { describe, expect, test } from "bun:test";
import { waitForContentStability } from "../src/lib/stability";

describe("content stability waiting and fallback", () => {
  test("completes cleanly when readyState is complete and content length stabilizes", async () => {
    let calls = 0;
    const view = {
      async evaluate<T>() {
        calls++;
        return { contentLen: calls === 1 ? 100 : 250, readyState: "complete" } as T;
      },
    };

    const result = await waitForContentStability(view, {
      maxWaitMs: 2_000,
      stableWindowMs: 5,
      stableThreshold: 2,
      deadlineAt: Date.now() + 10_000,
    });

    expect(result).toEqual({ partial: false, evaluateBlocked: false });
    expect(calls).toBe(4);
  });

  test("retries transient evaluate errors and still succeeds", async () => {
    let calls = 0;
    const view = {
      async evaluate<T>() {
        calls++;
        if (calls === 1) throw new Error("Execution context was destroyed");
        return { contentLen: 500, readyState: "complete" } as T;
      },
    };

    const result = await waitForContentStability(view, {
      maxWaitMs: 2_000,
      stableWindowMs: 5,
      stableThreshold: 2,
      deadlineAt: Date.now() + 10_000,
    });

    expect(result).toEqual({ partial: false, evaluateBlocked: false });
    expect(calls).toBe(4);
  });

  test("falls back gracefully with partial=true on repeated evaluate rejections", async () => {
    let calls = 0;
    const view = {
      async evaluate<T>(): Promise<T> {
        calls++;
        throw new Error("Context unavailable");
      },
    };

    const result = await waitForContentStability(view, {
      maxWaitMs: 2_000,
      stableWindowMs: 5,
      stableThreshold: 2,
      deadlineAt: Date.now() + 10_000,
      maxConsecutiveErrors: 3,
    });

    expect(result).toEqual({ partial: true, evaluateBlocked: false });
    expect(calls).toBe(3);
  });

  test("marks evaluateBlocked when evaluate hangs past check timeout", async () => {
    const view = {
      evaluate<T>(): Promise<T> {
        return new Promise<T>(() => {});
      },
    };

    const result = await waitForContentStability(view, {
      maxWaitMs: 2_000,
      stableWindowMs: 5,
      stableThreshold: 2,
      deadlineAt: Date.now() + 10_000,
      checkTimeoutMs: 30,
      reserveMs: 100,
    });

    expect(result).toEqual({ partial: true, evaluateBlocked: true });
  });

  test("stops before deadlineAt to preserve time for snapshot capture", async () => {
    let len = 0;
    const view = {
      async evaluate<T>() {
        len += 10;
        return { contentLen: len, readyState: "interactive" } as T;
      },
    };
    const deadlineAt = Date.now() + 200;

    const result = await waitForContentStability(view, {
      maxWaitMs: 5_000,
      stableWindowMs: 10,
      stableThreshold: 3,
      deadlineAt,
      reserveMs: 100,
    });

    expect(result).toEqual({ partial: true, evaluateBlocked: false });
    expect(deadlineAt - Date.now()).toBeGreaterThanOrEqual(40);
  });
});
