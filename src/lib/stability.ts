import { FALLBACK_SNAPSHOT_RESERVE_MS } from "./challenge";
import { OperationTimeoutError, withTimeout } from "./timeout";

export interface ContentStabilityOptions {
  maxWaitMs: number;
  stableWindowMs: number;
  stableThreshold: number;
  deadlineAt: number;
  signal?: AbortSignal;
  checkTimeoutMs?: number;
  reserveMs?: number;
  maxConsecutiveErrors?: number;
}

export interface ContentStabilityResult {
  partial: boolean;
  evaluateBlocked: boolean;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Wait until DOM readyState is complete and innerText length stabilizes,
 * while reserving a window before deadlineAt for DOM snapshot capture and
 * gracefully falling back instead of closing the view on evaluate errors.
 */
export async function waitForContentStability(
  view: Pick<Bun.WebView, "evaluate">,
  options: ContentStabilityOptions,
): Promise<ContentStabilityResult> {
  const {
    maxWaitMs,
    stableWindowMs,
    stableThreshold,
    deadlineAt,
    signal,
    checkTimeoutMs = 5_000,
    reserveMs: requestedReserveMs = FALLBACK_SNAPSHOT_RESERVE_MS,
    maxConsecutiveErrors = 3,
  } = options;

  const remaining = Math.max(0, deadlineAt - Date.now());
  const reserveMs = Math.min(requestedReserveMs, Math.floor(remaining / 2));
  const stopAt = Math.min(Date.now() + maxWaitMs, deadlineAt - reserveMs);

  let lastLen = -1;
  let stableCount = 0;
  let consecutiveErrors = 0;

  while (true) {
    if (signal?.aborted) throw new Error("Request aborted");
    if (Date.now() >= stopAt) {
      return { partial: true, evaluateBlocked: false };
    }

    const leftBeforeDeadline = deadlineAt - Date.now();
    const minGuard = Math.min(
      Math.floor(reserveMs / 2),
      Math.floor(leftBeforeDeadline / 2),
    );
    const timeout = Math.max(
      250,
      Math.min(checkTimeoutMs, leftBeforeDeadline - minGuard),
    );
    if (leftBeforeDeadline <= 0 || timeout <= 0) {
      return { partial: true, evaluateBlocked: false };
    }

    try {
      const contentState = await withTimeout(
        view.evaluate<{ contentLen: number; readyState: string }>(
          "({ contentLen: document.body?.innerText?.length ?? 0, readyState: document.readyState })",
        ),
        timeout,
        "content check",
      );
      consecutiveErrors = 0;

      if (
        contentState.readyState === "complete" &&
        contentState.contentLen === lastLen
      ) {
        stableCount++;
        if (stableCount >= stableThreshold) {
          return { partial: false, evaluateBlocked: false };
        }
      } else {
        stableCount = 0;
        lastLen = contentState.contentLen;
      }
    } catch (error) {
      if (signal?.aborted) throw new Error("Request aborted");
      if (error instanceof OperationTimeoutError) {
        return { partial: true, evaluateBlocked: true };
      }

      consecutiveErrors++;
      if (consecutiveErrors >= maxConsecutiveErrors) {
        return { partial: true, evaluateBlocked: false };
      }
    }

    const sleepMs = Math.min(stableWindowMs, Math.max(0, stopAt - Date.now()));
    if (sleepMs <= 0) {
      return { partial: true, evaluateBlocked: false };
    }
    await sleep(sleepMs, signal);
  }
}
