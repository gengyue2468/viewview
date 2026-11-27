export interface FlightHandle<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

/**
 * Coalesces concurrent identical cacheable requests onto a single leader
 * promise without sharing private/non-cacheable responses.
 */
export class Singleflight<T> {
  private flights = new Map<string, Promise<T>>();

  get(key: string): Promise<T> | undefined {
    return this.flights.get(key);
  }

  start(key: string): FlightHandle<T> {
    let resolveFn!: (value: T) => void;
    let rejectFn!: (reason?: unknown) => void;
    let settled = false;

    const promise = new Promise<T>((resolve, reject) => {
      resolveFn = resolve;
      rejectFn = reject;
    });

    // Prevent unhandled rejection if no follower is attached when the leader fails.
    promise.catch(() => {});

    const cleanup = () => {
      if (this.flights.get(key) === promise) {
        this.flights.delete(key);
      }
    };

    this.flights.set(key, promise);

    return {
      promise,
      resolve(value: T) {
        if (settled) return;
        settled = true;
        cleanup();
        resolveFn(value);
      },
      reject(reason?: unknown) {
        if (settled) return;
        settled = true;
        cleanup();
        rejectFn(reason);
      },
    };
  }

  get size(): number {
    return this.flights.size;
  }
}

export function awaitWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    return Promise.reject(new Error("Request aborted"));
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("Request aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
