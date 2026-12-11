import { HttpError, RateLimitError } from '../core/errors.js';
import { collectSecrets, maskSecrets, maskText, maskUrl } from './mask.js';
import { BucketBlockedError, TokenBucket, realSleep, type RateLimit, type Sleep } from './rate-limit.js';

/** The subset of `fetch` the client needs; inject a fake in tests. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface RetryPolicy {
  /** Attempts in total, the first one included. */
  maxAttempts: number;
  /** Backoff before the second attempt; doubles each time, with jitter. */
  baseDelayMs: number;
  /** Cap of one backoff delay. */
  maxDelayMs: number;
  /** A `Retry-After` longer than this is not waited out: the client gives up with `RateLimitError`. */
  maxRetryAfterMs: number;
}

export const DEFAULT_RETRY: Readonly<RetryPolicy> = Object.freeze({
  maxAttempts: 4,
  baseDelayMs: 1_000,
  maxDelayMs: 60_000,
  maxRetryAfterMs: 120_000,
});

export const DEFAULT_TIMEOUT_MS = 60_000;

/** Runs `callback` once after `ms` milliseconds; the returned function cancels it. Inject a fake in tests. */
export type SetTimer = (callback: () => void, ms: number) => () => void;

const realSetTimer: SetTimer = (callback, ms) => {
  const handle = setTimeout(callback, ms);
  return () => clearTimeout(handle);
};

export interface HttpClientOptions {
  fetch?: FetchLike;
  /** Clock in epoch ms. */
  now?: () => number;
  sleep?: Sleep;
  /** Timer of the per-attempt timeout. */
  setTimer?: SetTimer;
  /** Random number in [0, 1) for jitter. */
  random?: () => number;
  /** Per-attempt timeout. */
  timeoutMs?: number;
  retry?: Partial<RetryPolicy>;
  /** Rate limit per source id; sources without an entry are not limited. */
  rateLimits?: Record<string, RateLimit>;
  userAgent?: string;
}

export interface HttpRequest {
  /** Source id, selects the rate limit. */
  source: string;
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  /**
   * Non-2xx statuses returned as a response instead of thrown, for sources that put a machine-readable error
   * document in the body (ENTSO-E answers HTTP 400 with an acknowledgement). Retryable statuses are still retried.
   */
  okStatuses?: readonly number[];
}

export interface HttpResponse {
  status: number;
  headers: Headers;
  /** Request URL with secrets masked. */
  url: string;
  body: Uint8Array;
  text(): string;
}

/**
 * What adapters need from HTTP: one request, with rate limiting, retries, timeouts and secret masking left to the
 * implementation. `HttpClient` is the implementation; tests may supply their own.
 */
export interface Http {
  request(req: HttpRequest): Promise<HttpResponse>;
}

const ERROR_SNIPPET_CHARS = 300;
const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Parses `Retry-After`: delay seconds or an HTTP date. Returns milliseconds from `now`, never negative; `null` when
 * the header is missing or unreadable.
 */
export function parseRetryAfter(value: string | null, now: number): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  // Only the IMF-fixdate form of RFC 9110; Date.parse alone would accept almost anything.
  if (!IMF_FIXDATE.test(trimmed)) return null;
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.max(0, date - now);
}

/** Errors that retrying cannot fix: a malformed URL or invalid fetch arguments. */
function isRetryableNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return true;
  const code = errorCode(err) ?? errorCode(err.cause);
  return code === undefined || !/^ERR_INVALID/.test(code);
}

function errorCode(err: unknown): string | undefined {
  return err !== null && typeof err === 'object' && 'code' in err ? String(err.code) : undefined;
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599);
}

class TimeoutSignal {
  readonly controller = new AbortController();
  timedOut = false;
  private readonly cancelTimer: () => void;
  private readonly onParentAbort: () => void;

  constructor(
    private readonly parent: AbortSignal | undefined,
    timeoutMs: number,
    setTimer: SetTimer,
  ) {
    this.cancelTimer = setTimer(() => {
      this.timedOut = true;
      this.controller.abort(new Error(`timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    this.onParentAbort = () => this.controller.abort(parent?.reason);
    // AbortSignal.any() is missing in early Node 20 releases, so the signals are combined by hand.
    if (parent?.aborted) this.controller.abort(parent.reason);
    else parent?.addEventListener('abort', this.onParentAbort, { once: true });
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  dispose(): void {
    this.cancelTimer();
    this.parent?.removeEventListener('abort', this.onParentAbort);
  }
}

/**
 * HTTP client shared by all adapters (design §5): per-source token-bucket rate limit, retry with exponential
 * backoff and jitter on network errors, timeouts, 429 and 5xx, `Retry-After`, a per-attempt timeout and secret
 * masking. Every error it throws is an `HttpError` (or `RateLimitError`) with a masked URL, except that a caller's
 * own abort rejects with the signal's reason.
 */
export class HttpClient implements Http {
  private readonly fetchFn: FetchLike;
  private readonly now: () => number;
  private readonly sleep: Sleep;
  private readonly setTimer: SetTimer;
  private readonly random: () => number;
  private readonly timeoutMs: number;
  private readonly retry: RetryPolicy;
  private readonly rateLimits: Record<string, RateLimit>;
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly userAgent: string;

  constructor(options: HttpClientOptions = {}) {
    this.fetchFn = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? realSleep;
    this.setTimer = options.setTimer ?? realSetTimer;
    this.random = options.random ?? Math.random;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retry = { ...DEFAULT_RETRY, ...options.retry };
    if (!Number.isInteger(this.retry.maxAttempts) || this.retry.maxAttempts < 1) {
      throw new RangeError(`retry.maxAttempts must be an integer >= 1, got ${this.retry.maxAttempts}`);
    }
    this.rateLimits = { ...options.rateLimits };
    this.userAgent = options.userAgent ?? 'gridlens';
  }

  /** The rate limit applied to a source, or `undefined` when its requests are not throttled. */
  rateLimit(source: string): RateLimit | undefined {
    const limit = this.rateLimits[source];
    return limit === undefined ? undefined : { ...limit };
  }

  /** The token bucket of a source, or `undefined` when the source has no rate limit. Internal; used by tests. */
  bucket(source: string): TokenBucket | undefined {
    let bucket = this.buckets.get(source);
    if (bucket === undefined) {
      const limit = this.rateLimits[source];
      if (limit === undefined) return undefined;
      bucket = new TokenBucket(limit, this.now, this.sleep);
      this.buckets.set(source, bucket);
    }
    return bucket;
  }

  /** Backoff before attempt `attempt + 1`: exponential, capped, with jitter in [50 %, 100 %]. */
  backoffMs(attempt: number): number {
    const exp = Math.min(this.retry.maxDelayMs, this.retry.baseDelayMs * 2 ** (attempt - 1));
    return Math.round(exp / 2 + (exp / 2) * this.random());
  }

  async request(req: HttpRequest): Promise<HttpResponse> {
    const headers: Record<string, string> = { 'user-agent': this.userAgent, ...req.headers };
    const secrets = collectSecrets(req.url, headers);
    const safeUrl = maskUrl(req.url);
    // Free text (error reasons, response bodies) is never parsed as a URL, only masked textually.
    const mask = (text: string): string => maskText(maskSecrets(text, secrets));
    const method = req.method ?? 'GET';
    const bucket = this.bucket(req.source);
    const timeoutMs = req.timeoutMs ?? this.timeoutMs;
    const { maxAttempts, maxRetryAfterMs } = this.retry;

    for (let attempt = 1; ; attempt++) {
      if (req.signal?.aborted) throw req.signal.reason;
      if (bucket !== undefined) {
        try {
          await bucket.acquire(req.signal, maxRetryAfterMs);
        } catch (err) {
          // A source that banned us earlier is not waited out for longer than a Retry-After would be.
          if (!(err instanceof BucketBlockedError)) throw err;
          throw new RateLimitError(
            `${method} ${safeUrl} not sent: the source asked to wait another ${Math.ceil(err.remainingMs / 1000)} s`,
            { status: null, url: safeUrl, retryAfterMs: err.remainingMs },
          );
        }
      }

      const timeout = new TimeoutSignal(req.signal, timeoutMs, this.setTimer);
      let response: Response | undefined;
      let body: Uint8Array | undefined;
      let failure: unknown;
      try {
        const init: RequestInit = { method, headers, signal: timeout.signal };
        if (req.body !== undefined) init.body = req.body;
        response = await this.fetchFn(req.url, init);
        body = new Uint8Array(await response.arrayBuffer());
      } catch (err) {
        failure = err;
      } finally {
        timeout.dispose();
      }
      if (response === undefined || body === undefined) {
        if (req.signal?.aborted) throw req.signal.reason;
        const reason = timeout.timedOut ? `timed out after ${timeoutMs} ms` : describeNetworkError(failure);
        const retryable = timeout.timedOut || isRetryableNetworkError(failure);
        if (!retryable || attempt >= maxAttempts) {
          const tail = retryable ? ` (gave up after ${attempt} attempts)` : '';
          throw new HttpError(`${method} ${safeUrl} failed: ${mask(reason)}${tail}`, { status: null, url: safeUrl });
        }
        await this.sleep(this.backoffMs(attempt), req.signal);
        continue;
      }

      const { status } = response;
      if ((status >= 200 && status <= 299) || (req.okStatuses?.includes(status) && !isRetryableStatus(status))) {
        return makeResponse(status, response.headers, safeUrl, body);
      }

      // Mask the whole body before cutting it, so a secret that crosses the cut cannot leak its first characters.
      const snippet = mask(new TextDecoder().decode(body)).slice(0, ERROR_SNIPPET_CHARS).trim();
      const detail = `${method} ${safeUrl} returned HTTP ${status}${snippet ? `: ${snippet}` : ''}`;
      if (!isRetryableStatus(status)) {
        throw new HttpError(detail, { status, url: safeUrl });
      }

      const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'), this.now());
      if (retryAfterMs !== null && retryAfterMs > maxRetryAfterMs) {
        bucket?.blockUntil(this.now() + retryAfterMs);
        throw new RateLimitError(
          `${detail}; asked to wait ${Math.ceil(retryAfterMs / 1000)} s, more than the allowed ` +
            `${Math.ceil(maxRetryAfterMs / 1000)} s, giving up`,
          { status, url: safeUrl, retryAfterMs },
        );
      }
      if (attempt >= maxAttempts) {
        const message = `${detail} (gave up after ${attempt} attempts)`;
        if (status === 429) throw new RateLimitError(message, { status, url: safeUrl, retryAfterMs });
        throw new HttpError(message, { status, url: safeUrl });
      }
      // Retry-After is a lower bound, never a reason to skip the backoff (a "0" would otherwise mean hammering).
      const waitMs = Math.max(retryAfterMs ?? 0, this.backoffMs(attempt));
      if (bucket !== undefined) {
        // Honour the wait for every request to this source, not only this one.
        bucket.blockUntil(this.now() + waitMs);
      } else {
        await this.sleep(waitMs, req.signal);
      }
    }
  }

  /** GET and return the response. */
  get(source: string, url: string, init: Omit<HttpRequest, 'source' | 'url' | 'method' | 'body'> = {}): Promise<HttpResponse> {
    return this.request({ ...init, source, url, method: 'GET' });
  }
}

function describeNetworkError(err: unknown): string {
  if (err instanceof Error) {
    const code = errorCode(err.cause);
    return code !== undefined ? `${err.message} (${code})` : err.message;
  }
  return String(err);
}

function makeResponse(status: number, headers: Headers, url: string, body: Uint8Array): HttpResponse {
  return {
    status,
    headers,
    url,
    body,
    text: () => new TextDecoder().decode(body),
  };
}
