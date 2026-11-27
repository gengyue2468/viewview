export class OperationTimeoutError extends Error {
  status = 504;
}

export async function withTimeout<T>(
  promise: Promise<T>,
  timeout: number,
  label: string,
  onTimeout?: () => void,
): Promise<T> {
  if (!Number.isFinite(timeout) || timeout <= 0) return promise;
  let id: ReturnType<typeof setTimeout> | undefined;
  const t = new Promise<never>((_, reject) => {
    id = setTimeout(() => {
      reject(new OperationTimeoutError(`${label} failed after ${timeout}ms`));
      onTimeout?.();
    }, timeout);
  });
  try {
    return await Promise.race([promise, t]);
  } finally {
    if (id) clearTimeout(id);
  }
}

export function remainingTime(
  deadlineAt: number,
  requestedMs: number,
  label: string,
): number {
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    throw new OperationTimeoutError(`request deadline exceeded during ${label}`);
  }
  return Math.min(requestedMs, remaining);
}
