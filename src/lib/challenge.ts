import { OperationTimeoutError, withTimeout } from "./timeout";

export const DEFAULT_CHALLENGE_WAIT_MS = 300_000;
export const CHALLENGE_POLL_MS = 1_000;
export const FALLBACK_SNAPSHOT_RESERVE_MS = 8_000;
export const MAX_CONSECUTIVE_CHALLENGE_ERRORS = 5;

export const CHALLENGE_TITLE_PATTERN =
  /^(?:just a moment|checking your browser|verifying you are human|verify you are human|security check|browser verification|human verification|access verification|one more step|making sure you're not a bot|are you a human|checking your connection|performing security verification|proving you're not a robot|humanity check in progress|checking for signs of life|请稍候|正在检查您的浏览器|正在验证您是否为真人|真人验证|安全检查|浏览器验证|访问验证|还差一步|正在确认您不是机器人|您是真人吗)(?:\.{1,3}|[!。…])?$/i;

export const CHALLENGE_BODY_PATTERN =
  /(?:checking your browser|verify you are human|security verification|prove you are human|enable javascript and cookies|正在验证您|正在进行安全检查|请完成安全验证)/i;

export const CHALLENGE_BODY_MAX_TEXT_LENGTH = 1_500;
const CHALLENGE_HTTP_STATUSES = new Set([403, 429, 503]);

export interface ChallengeState {
  title: string;
  url: string;
  text: string;
  textLength?: number;
  readyState: string;
}

export interface ChallengeDiagnostics {
  challengeDetectedAt?: number;
  challengeCompletedAt?: number;
  challengeFallback?: boolean;
  challengeFallbackReason?: "timeout" | "error";
}

export interface ChallengeResult {
  status: "none" | "completed" | "fallback";
  evaluateBlocked: boolean;
  reason?: "timeout" | "error";
}

export interface ChallengeWaitOptions {
  maxWaitMs: number;
  deadlineAt: number;
  diagnostics: ChallengeDiagnostics;
  getResponseStatus?: () => number | undefined;
  signal?: AbortSignal;
  pollMs?: number;
  checkTimeoutMs?: number;
  reserveMs?: number;
  maxConsecutiveErrors?: number;
}

export function isChallengePage(
  state: ChallengeState,
  responseStatus?: number,
): boolean {
  const title = state.title.replace(/\s+/g, " ").trim();
  if (CHALLENGE_TITLE_PATTERN.test(title)) return true;

  const text = state.text.replace(/\s+/g, " ").trim();
  const effectiveLength = state.textLength ?? text.length;
  const isShortPage = effectiveLength < CHALLENGE_BODY_MAX_TEXT_LENGTH;
  const isChallengeStatus =
    responseStatus !== undefined && CHALLENGE_HTTP_STATUSES.has(responseStatus);

  if ((isShortPage || isChallengeStatus) && CHALLENGE_BODY_PATTERN.test(text)) {
    return true;
  }

  return false;
}

export async function getChallengeState(
  view: Pick<Bun.WebView, "evaluate">,
  timeoutMs: number,
): Promise<ChallengeState> {
  // Do not close the WebView on timeout: a timed-out evaluate leaves the view
  // alive so callers can still fall back to CDP DOM extraction.
  return withTimeout(
    view.evaluate<ChallengeState>(`(() => {
      const bodyText = (document.body?.innerText || "").trim();
      return {
        title: document.title || "",
        url: location.href,
        text: bodyText.slice(0, 4000),
        textLength: bodyText.length,
        readyState: document.readyState
      };
    })()`),
    timeoutMs,
    "challenge check",
  );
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

function computeReserveMs(deadlineAt: number, requestedReserveMs: number): number {
  const remaining = Math.max(0, deadlineAt - Date.now());
  return Math.min(requestedReserveMs, Math.floor(remaining / 2));
}

function computeCheckTimeoutMs(
  deadlineAt: number,
  maxCheckMs: number,
  reserveMs: number,
): number {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) return 0;
  // Leave at least half the reserve window for a subsequent CDP DOM fallback
  // even if this evaluate call hangs.
  const minGuard = Math.min(Math.floor(reserveMs / 2), Math.floor(remaining / 2));
  return Math.max(250, Math.min(maxCheckMs, remaining - minGuard));
}

export async function waitForChallengeCompletion(
  view: Pick<Bun.WebView, "evaluate">,
  options: ChallengeWaitOptions,
): Promise<ChallengeResult> {
  const {
    maxWaitMs,
    deadlineAt,
    diagnostics,
    getResponseStatus,
    signal,
    pollMs = CHALLENGE_POLL_MS,
    checkTimeoutMs = 5_000,
    reserveMs: requestedReserveMs = FALLBACK_SNAPSHOT_RESERVE_MS,
    maxConsecutiveErrors = MAX_CONSECUTIVE_CHALLENGE_ERRORS,
  } = options;

  const fallback = (
    reason: "timeout" | "error",
    evaluateBlocked: boolean,
  ): ChallengeResult => {
    diagnostics.challengeFallback = true;
    diagnostics.challengeFallbackReason = reason;
    return { status: "fallback", evaluateBlocked, reason };
  };

  if (signal?.aborted) {
    throw new Error("Request aborted");
  }

  const reserveMs = computeReserveMs(deadlineAt, requestedReserveMs);
  const availableWaitMs = Math.max(0, deadlineAt - Date.now() - reserveMs);
  const waitDeadline = Date.now() + Math.min(Math.max(0, maxWaitMs), availableWaitMs);

  let initialState: ChallengeState | null = null;
  let consecutiveErrors = 0;

  // Initial check with bounded retry for transient navigation-context errors.
  while (true) {
    if (signal?.aborted) throw new Error("Request aborted");
    const timeout = computeCheckTimeoutMs(deadlineAt, checkTimeoutMs, reserveMs);
    if (timeout <= 0) {
      return fallback("timeout", false);
    }

    try {
      initialState = await getChallengeState(view, timeout);
      consecutiveErrors = 0;
      break;
    } catch (error) {
      if (signal?.aborted) throw new Error("Request aborted");
      if (error instanceof OperationTimeoutError) {
        return fallback("timeout", true);
      }

      consecutiveErrors++;
      const remainingToWait = waitDeadline - Date.now();
      if (consecutiveErrors >= maxConsecutiveErrors || remainingToWait <= 0) {
        return fallback("error", false);
      }
      await sleep(Math.min(pollMs, remainingToWait), signal);
    }
  }

  if (!isChallengePage(initialState, getResponseStatus?.())) {
    return { status: "none", evaluateBlocked: false };
  }

  diagnostics.challengeDetectedAt = Date.now();

  while (Date.now() < waitDeadline) {
    if (signal?.aborted) throw new Error("Request aborted");

    const remainingToWait = waitDeadline - Date.now();
    await sleep(Math.min(pollMs, remainingToWait), signal);
    if (signal?.aborted) throw new Error("Request aborted");

    const timeout = computeCheckTimeoutMs(deadlineAt, checkTimeoutMs, reserveMs);
    if (timeout <= 0) {
      return fallback("timeout", false);
    }

    try {
      const state = await getChallengeState(view, timeout);
      consecutiveErrors = 0;
      if (
        !isChallengePage(state, getResponseStatus?.()) &&
        state.readyState === "complete"
      ) {
        diagnostics.challengeCompletedAt = Date.now();
        return { status: "completed", evaluateBlocked: false };
      }
    } catch (error) {
      if (signal?.aborted) throw new Error("Request aborted");
      if (error instanceof OperationTimeoutError) {
        return fallback("timeout", true);
      }

      // Challenge pages frequently reload/redirect as they resolve, which can
      // transiently destroy the JS execution context. Retry before falling back.
      consecutiveErrors++;
      if (consecutiveErrors >= maxConsecutiveErrors) {
        return fallback("error", false);
      }
    }
  }

  return fallback("timeout", false);
}
