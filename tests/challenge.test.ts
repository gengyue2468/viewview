import { describe, expect, test } from "bun:test";
import {
  isChallengePage,
  waitForChallengeCompletion,
  type ChallengeDiagnostics,
  type ChallengeState,
} from "../src/lib/challenge";

function createMockView(
  handler: (callIndex: number) => Promise<ChallengeState>,
) {
  let calls = 0;
  return {
    get calls() {
      return calls;
    },
    evaluate<T>(): Promise<T> {
      calls++;
      return handler(calls) as Promise<T>;
    },
  };
}

describe("challenge detection and fallback", () => {
  test("returns none immediately for a normal page", async () => {
    const view = createMockView(async () => ({
      title: "Hello World",
      url: "https://example.com/",
      text: "Normal article body",
      readyState: "complete",
    }));
    const diagnostics: ChallengeDiagnostics = {};

    const result = await waitForChallengeCompletion(view, {
      maxWaitMs: 5_000,
      deadlineAt: Date.now() + 20_000,
      diagnostics,
      pollMs: 10,
    });

    expect(result).toEqual({ status: "none", evaluateBlocked: false });
    expect(diagnostics.challengeDetectedAt).toBeUndefined();
    expect(diagnostics.challengeFallback).toBeUndefined();
    expect(view.calls).toBe(1);
  });

  test("retries transient evaluate errors during challenge redirect and completes", async () => {
    const view = createMockView(async (call) => {
      if (call === 1) {
        return {
          title: "Just a moment...",
          url: "https://example.com/",
          text: "Checking your browser",
          readyState: "complete",
        };
      }
      if (call === 2) {
        throw new Error("Execution context was destroyed");
      }
      return {
        title: "Target Page",
        url: "https://example.com/article",
        text: "Real page content",
        readyState: "complete",
      };
    });
    const diagnostics: ChallengeDiagnostics = {};

    const result = await waitForChallengeCompletion(view, {
      maxWaitMs: 5_000,
      deadlineAt: Date.now() + 20_000,
      diagnostics,
      pollMs: 10,
    });

    expect(result).toEqual({ status: "completed", evaluateBlocked: false });
    expect(diagnostics.challengeDetectedAt).toBeDefined();
    expect(diagnostics.challengeCompletedAt).toBeDefined();
    expect(diagnostics.challengeFallback).toBeUndefined();
    expect(view.calls).toBe(3);
  });

  test("falls back instead of throwing when challenge does not resolve in time", async () => {
    const view = createMockView(async () => ({
      title: "Just a moment...",
      url: "https://example.com/",
      text: "Verify you are human",
      readyState: "complete",
    }));
    const diagnostics: ChallengeDiagnostics = {};

    const result = await waitForChallengeCompletion(view, {
      maxWaitMs: 40,
      deadlineAt: Date.now() + 20_000,
      diagnostics,
      pollMs: 10,
    });

    expect(result).toEqual({
      status: "fallback",
      evaluateBlocked: false,
      reason: "timeout",
    });
    expect(diagnostics.challengeDetectedAt).toBeDefined();
    expect(diagnostics.challengeCompletedAt).toBeUndefined();
    expect(diagnostics.challengeFallback).toBe(true);
    expect(diagnostics.challengeFallbackReason).toBe("timeout");
  });

  test("reserves time before request deadline for fallback DOM capture", async () => {
    const view = createMockView(async () => ({
      title: "Security Check",
      url: "https://example.com/",
      text: "Please complete verification",
      readyState: "complete",
    }));
    const diagnostics: ChallengeDiagnostics = {};
    const deadlineAt = Date.now() + 200;

    const result = await waitForChallengeCompletion(view, {
      maxWaitMs: 300_000,
      deadlineAt,
      diagnostics,
      pollMs: 10,
      reserveMs: 100,
    });

    expect(result.status).toBe("fallback");
    expect(deadlineAt - Date.now()).toBeGreaterThanOrEqual(40);
  });

  test("supports maxWaitMs=0 to immediately fall back on challenge pages", async () => {
    const view = createMockView(async () => ({
      title: "请稍候",
      url: "https://example.com/",
      text: "正在进行安全检查",
      readyState: "complete",
    }));
    const diagnostics: ChallengeDiagnostics = {};

    const result = await waitForChallengeCompletion(view, {
      maxWaitMs: 0,
      deadlineAt: Date.now() + 10_000,
      diagnostics,
      pollMs: 50,
    });

    expect(result).toEqual({
      status: "fallback",
      evaluateBlocked: false,
      reason: "timeout",
    });
    expect(view.calls).toBe(1);
  });

  test("falls back when evaluate repeatedly rejects", async () => {
    const view = createMockView(async () => {
      throw new Error("Target context rejected evaluation");
    });
    const diagnostics: ChallengeDiagnostics = {};

    const result = await waitForChallengeCompletion(view, {
      maxWaitMs: 5_000,
      deadlineAt: Date.now() + 20_000,
      diagnostics,
      pollMs: 5,
      maxConsecutiveErrors: 3,
    });

    expect(result).toEqual({
      status: "fallback",
      evaluateBlocked: false,
      reason: "error",
    });
    expect(diagnostics.challengeFallback).toBe(true);
    expect(diagnostics.challengeFallbackReason).toBe("error");
    expect(view.calls).toBe(3);
  });

  test("marks evaluateBlocked when challenge evaluate hangs past timeout", async () => {
    const view = createMockView(() => new Promise<ChallengeState>(() => {}));
    const diagnostics: ChallengeDiagnostics = {};

    const result = await waitForChallengeCompletion(view, {
      maxWaitMs: 5_000,
      deadlineAt: Date.now() + 20_000,
      diagnostics,
      checkTimeoutMs: 40,
      reserveMs: 100,
    });

    expect(result).toEqual({
      status: "fallback",
      evaluateBlocked: true,
      reason: "timeout",
    });
    expect(diagnostics.challengeFallback).toBe(true);
  });

  test("detects challenge titles and body markers accurately without false positives on long articles", () => {
    expect(
      isChallengePage({
        title: "Just a moment...",
        url: "https://example.com",
        text: "",
        readyState: "complete",
      }),
    ).toBe(true);
    expect(
      isChallengePage({
        title: "Example Article",
        url: "https://example.com",
        text: "Welcome to our blog post.",
        readyState: "complete",
      }),
    ).toBe(false);

    // Long normal article discussing Cloudflare/security verification should NOT trigger challenge wait.
    const longArticle =
      "In this guide we explain how security verification and enable javascript and cookies pages work. " +
      "A".repeat(2000);
    expect(
      isChallengePage(
        {
          title: "Understanding Bot Protection",
          url: "https://example.com/blog",
          text: longArticle,
          textLength: longArticle.length,
          readyState: "complete",
        },
        200,
      ),
    ).toBe(false);

    // Same body marker on HTTP 403/503 or short interstitial page SHOULD trigger challenge detection.
    expect(
      isChallengePage(
        {
          title: "Access Denied",
          url: "https://example.com/blog",
          text: longArticle,
          textLength: longArticle.length,
          readyState: "complete",
        },
        403,
      ),
    ).toBe(true);
    expect(
      isChallengePage(
        {
          title: "Attention",
          url: "https://example.com/blog",
          text: "Please enable javascript and cookies to continue.",
          readyState: "complete",
        },
        200,
      ),
    ).toBe(true);
  });
});
