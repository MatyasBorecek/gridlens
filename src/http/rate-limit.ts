/** Allows `requests` requests per `intervalMs`, with bursts up to `requests`. */
export interface RateLimit {
  requests: number;
  intervalMs: number;
}

/** Waits `ms` milliseconds; rejects with the signal's reason when the signal aborts first. */
export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** Real sleep on `setTimeout`, abortable. */
export const realSleep: Sleep = (ms, signal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** Thrown by `TokenBucket.acquire` when the bucket is blocked for longer than the caller is willing to wait. */
export class BucketBlockedError extends Error {
  override readonly name = 'BucketBlockedError';
  constructor(readonly remainingMs: number) {
    super(`source is blocked for another ${Math.ceil(remainingMs / 1000)} s`);
  }
}

/**
 * Token bucket for one source. Callers are served one at a time in arrival order (a promise chain), so concurrent
 * requests never overshoot the limit. `blockUntil` pauses the bucket, used when a source sends `Retry-After`.
 */
export class TokenBucket {
  readonly limit: RateLimit;
  private tokens: number;
  private last: number;
  private blockedUntil = -Infinity;
  private queue: Promise<void> = Promise.resolve();

  constructor(
    limit: RateLimit,
    private readonly now: () => number,
    private readonly sleep: Sleep,
  ) {
    if (!(limit.requests >= 1) || !Number.isFinite(limit.requests)) {
      throw new RangeError(`RateLimit.requests must be a finite number >= 1, got ${limit.requests}`);
    }
    if (!(limit.intervalMs > 0) || !Number.isFinite(limit.intervalMs)) {
      throw new RangeError(`RateLimit.intervalMs must be a positive finite number, got ${limit.intervalMs}`);
    }
    this.limit = limit;
    this.tokens = limit.requests;
    this.last = now();
  }

  /** Do not hand out tokens before instant `t`. */
  blockUntil(t: number): void {
    if (t > this.blockedUntil) this.blockedUntil = t;
  }

  /** Milliseconds the bucket stays blocked from now; 0 when it is not blocked. */
  blockedForMs(): number {
    return Math.max(0, this.blockedUntil - this.now());
  }

  /**
   * Resolves when a token is available and consumed. Rejects (without consuming) as soon as `signal` aborts, even
   * while queued behind other callers, and with `BucketBlockedError` when the bucket is blocked for more than
   * `maxBlockMs`.
   */
  acquire(signal?: AbortSignal, maxBlockMs = Infinity): Promise<void> {
    const turn = this.queue.then(() => (signal?.aborted ? Promise.reject(signal.reason) : this.take(signal, maxBlockMs)));
    // The next caller waits for this one, whether it got a token or was aborted.
    this.queue = turn.catch(() => undefined);
    return raceAbort(turn, signal);
  }

  private refill(): void {
    const now = this.now();
    const elapsed = Math.max(0, now - this.last);
    this.last = now;
    this.tokens = Math.min(this.limit.requests, this.tokens + (elapsed * this.limit.requests) / this.limit.intervalMs);
  }

  private async take(signal: AbortSignal | undefined, maxBlockMs: number): Promise<void> {
    for (;;) {
      if (signal?.aborted) throw signal.reason;
      const now = this.now();
      if (now < this.blockedUntil) {
        if (this.blockedUntil - now > maxBlockMs) throw new BucketBlockedError(this.blockedUntil - now);
        await this.sleep(this.blockedUntil - now, signal);
        continue;
      }
      this.refill();
      if (this.tokens >= 1) {
        this.tokens -= 1;
        return;
      }
      const waitMs = Math.ceil(((1 - this.tokens) * this.limit.intervalMs) / this.limit.requests);
      await this.sleep(Math.max(1, waitMs), signal);
    }
  }
}

/** `promise`, but rejecting with the signal's reason as soon as `signal` aborts. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}
