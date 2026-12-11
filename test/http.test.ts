import { describe, expect, it } from 'vitest';
import { HttpError, RateLimitError } from '../src/core/index.js';
import {
  HttpClient,
  chunkPeriod,
  parseRetryAfter,
  type FetchLike,
  type HttpClientOptions,
  type SetTimer,
  type Sleep,
} from '../src/http/index.js';
import { collectSecrets, maskHeaders, maskSecrets, maskText, maskUrl } from '../src/http/mask.js';
import { TokenBucket, realSleep } from '../src/http/rate-limit.js';

/** A clock that only moves when the code under test sleeps. */
function fakeTime(start = 1_000_000) {
  const state = { now: start, sleeps: [] as number[] };
  const sleep: Sleep = async (ms, signal) => {
    if (signal?.aborted) throw signal.reason;
    state.sleeps.push(ms);
    state.now += ms;
  };
  return { state, now: () => state.now, sleep };
}

type Reply = Response | Error | ((url: string, init: RequestInit) => Promise<Response>);

function fakeFetch(replies: Reply[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    const next = replies.shift();
    if (next === undefined) throw new Error('no more replies');
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next(url, init);
    return next;
  };
  return { fetch, calls };
}

function client(replies: Reply[], options: HttpClientOptions = {}) {
  const time = fakeTime();
  const f = fakeFetch(replies);
  const http = new HttpClient({ fetch: f.fetch, now: time.now, sleep: time.sleep, random: () => 0.5, ...options });
  return { http, time, calls: f.calls };
}

const TOKEN = 'abcd-1234-secret-token';
const URL_WITH_TOKEN = `https://api.example.test/api?documentType=A44&securityToken=${TOKEN}`;

describe('HttpClient', () => {
  it('returns a 2xx response with a masked URL', async () => {
    const { http, calls } = client([new Response('{"ok":true}', { status: 200 })]);
    const res = await http.get('entsoe', URL_WITH_TOKEN);
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text())).toEqual({ ok: true });
    expect(res.text()).toBe('{"ok":true}');
    expect(res.url).not.toContain(TOKEN);
    expect(res.url).toContain('securityToken=***');
    expect(calls[0]?.url).toBe(URL_WITH_TOKEN);
    expect(new Headers(calls[0]?.init.headers).get('user-agent')).toBe('gridlens');
  });

  it('returns statuses listed in okStatuses instead of throwing, but still retries retryable ones', async () => {
    const { http } = client([new Response('<ack/>', { status: 400 })]);
    const res = await http.request({ source: 'x', url: 'https://a.test/', okStatuses: [400] });
    expect(res.status).toBe(400);
    expect(res.text()).toBe('<ack/>');
    const retried = client([new Response('busy', { status: 503 }), new Response('ok', { status: 200 })]);
    const ok = await retried.http.request({ source: 'x', url: 'https://a.test/', okStatuses: [503] });
    expect(ok.status).toBe(200);
    await expect(
      client([new Response('no', { status: 404 })]).http.request({ source: 'x', url: 'https://a.test/', okStatuses: [400] }),
    ).rejects.toThrow(HttpError);
  });

  it('sends POST bodies and custom headers', async () => {
    const { http, calls } = client([new Response(null, { status: 204 })]);
    await http.request({ source: 'x', url: 'https://a.test/', method: 'POST', body: 'q=1', headers: { 'x-api-key': 'k' } });
    expect(calls[0]?.init.method).toBe('POST');
    expect(calls[0]?.init.body).toBe('q=1');
  });

  it('retries 5xx with exponential backoff and jitter', async () => {
    const { http, time, calls } = client([
      new Response('down', { status: 503 }),
      new Response('down', { status: 502 }),
      new Response('ok', { status: 200 }),
    ]);
    const res = await http.get('x', 'https://a.test/');
    expect(res.text()).toBe('ok');
    expect(calls).toHaveLength(3);
    // random 0.5 -> 75 % of 1000 ms, then of 2000 ms.
    expect(time.state.sleeps).toEqual([750, 1500]);
  });

  it('retries network errors and gives up with an HttpError without secrets', async () => {
    const err = new TypeError(`fetch failed for ${URL_WITH_TOKEN}`, { cause: { code: 'ECONNRESET' } });
    const { http, calls } = client([err, err, err], { retry: { maxAttempts: 3 } });
    const caught = await http.get('entsoe', URL_WITH_TOKEN).catch((e: unknown) => e);
    expect(caught).toBeInstanceOf(HttpError);
    expect(caught).not.toBeInstanceOf(RateLimitError);
    const e = caught as HttpError;
    expect(e.status).toBeNull();
    expect(e.message).toContain('ECONNRESET');
    expect(e.message).toContain('3 attempts');
    expect(e.message).not.toContain(TOKEN);
    expect(e.url).not.toContain(TOKEN);
    expect(calls).toHaveLength(3);
  });

  it('does not retry other 4xx and masks the body snippet', async () => {
    const { http, calls } = client([new Response(`bad token ${TOKEN}`, { status: 401 })]);
    const e = (await http.get('entsoe', URL_WITH_TOKEN).catch((x: unknown) => x)) as HttpError;
    expect(e).toBeInstanceOf(HttpError);
    expect(e.status).toBe(401);
    expect(e.message).toContain('HTTP 401');
    expect(e.message).not.toContain(TOKEN);
    expect(calls).toHaveLength(1);
  });

  it('masks header secrets echoed in an error body', async () => {
    const key = 'fingrid-key-0123456789';
    const { http } = client([new Response(`invalid key ${key}`, { status: 403 })]);
    const e = (await http.get('fingrid', 'https://data.test/api', { headers: { 'x-api-key': key } }).catch((x: unknown) => x)) as Error;
    expect(e.message).toContain('invalid key ***');
  });

  it('honours Retry-After in seconds through the source bucket', async () => {
    const { http, time } = client(
      [new Response('', { status: 429, headers: { 'retry-after': '30' } }), new Response('ok', { status: 200 })],
      { rateLimits: { entsoe: { requests: 400, intervalMs: 60_000 } } },
    );
    const start = time.state.now;
    await http.get('entsoe', 'https://a.test/');
    expect(time.state.now - start).toBeGreaterThanOrEqual(30_000);
  });

  it('honours Retry-After by sleeping when the source has no bucket', async () => {
    const { http, time } = client([
      new Response('', { status: 503, headers: { 'retry-after': '5' } }),
      new Response('ok', { status: 200 }),
    ]);
    await http.get('x', 'https://a.test/');
    expect(time.state.sleeps).toEqual([5_000]);
  });

  it('gives up at once with RateLimitError when Retry-After is too long', async () => {
    const { http, calls, time } = client([new Response('', { status: 429, headers: { 'retry-after': '600' } })], {
      rateLimits: { entsoe: { requests: 400, intervalMs: 60_000 } },
    });
    const e = (await http.get('entsoe', 'https://a.test/').catch((x: unknown) => x)) as RateLimitError;
    expect(e).toBeInstanceOf(RateLimitError);
    expect(e.retryAfterMs).toBe(600_000);
    expect(e.code).toBe('RATE_LIMIT');
    expect(calls).toHaveLength(1);
    expect(time.state.sleeps).toEqual([]);
    // The ban is remembered: the next request is not sent and fails at once instead of waiting an hour.
    expect(http.bucket('entsoe')?.blockedForMs()).toBe(600_000);
    const again = (await http.get('entsoe', 'https://a.test/').catch((x: unknown) => x)) as RateLimitError;
    expect(again).toBeInstanceOf(RateLimitError);
    expect(again.retryAfterMs).toBe(600_000);
    expect(calls).toHaveLength(1);
    expect(time.state.sleeps).toEqual([]);
  });

  it('never retries faster than the backoff, even with Retry-After: 0', async () => {
    const { http, time } = client([
      new Response('', { status: 503, headers: { 'retry-after': '0' } }),
      new Response('', { status: 503, headers: { 'retry-after': 'garbage' } }),
      new Response('ok'),
    ]);
    await http.get('x', 'https://a.test/');
    expect(time.state.sleeps).toEqual([750, 1_500]);
  });

  it('honours Retry-After as an HTTP date', async () => {
    const start = Date.UTC(2025, 0, 1);
    const time = fakeTime(start);
    const f = fakeFetch([
      new Response('', { status: 429, headers: { 'retry-after': 'Wed, 01 Jan 2025 00:00:20 GMT' } }),
      new Response('ok'),
    ]);
    const http = new HttpClient({ fetch: f.fetch, now: time.now, sleep: time.sleep, random: () => 0.5 });
    await http.get('x', 'https://a.test/');
    expect(time.state.sleeps).toEqual([20_000]);
  });

  it('does not retry an invalid URL', async () => {
    const err = new TypeError('Invalid URL', { cause: { code: 'ERR_INVALID_URL' } });
    const { http, calls, time } = client([err]);
    await expect(http.get('x', 'not a url')).rejects.toBeInstanceOf(HttpError);
    expect(calls).toHaveLength(1);
    expect(time.state.sleeps).toEqual([]);
  });

  it('masks a secret that crosses the snippet cut', async () => {
    const key = 'SECRETTOKEN1234567890';
    const body = `${'x'.repeat(290)} invalid key ${key}`;
    const { http } = client([new Response(body, { status: 403 })]);
    const e = (await http.get('x', 'https://a.test/', { headers: { 'x-api-key': key } }).catch((x: unknown) => x)) as HttpError;
    expect(e.message).not.toContain('SECRET');
  });

  it('rejects at once when aborted during the backoff', async () => {
    const controller = new AbortController();
    const sleep: Sleep = async (_ms, signal) => {
      controller.abort(new Error('stop'));
      if (signal?.aborted) throw signal.reason;
    };
    const f = fakeFetch([new Response('', { status: 503 }), new Response('ok')]);
    const http = new HttpClient({ fetch: f.fetch, sleep });
    await expect(http.get('x', 'https://a.test/', { signal: controller.signal })).rejects.toThrow('stop');
    expect(f.calls).toHaveLength(1);
  });

  it('throws RateLimitError after repeated 429 and HttpError after repeated 5xx', async () => {
    const a = client([new Response('', { status: 429 }), new Response('', { status: 429 })], { retry: { maxAttempts: 2 } });
    await expect(a.http.get('x', 'https://a.test/')).rejects.toBeInstanceOf(RateLimitError);
    const b = client([new Response('', { status: 500 }), new Response('', { status: 500 })], { retry: { maxAttempts: 2 } });
    const e = await b.http.get('x', 'https://a.test/').catch((x: unknown) => x);
    expect(e).toBeInstanceOf(HttpError);
    expect(e).not.toBeInstanceOf(RateLimitError);
    expect((e as HttpError).status).toBe(500);
  });

  it('times out a hanging request and retries it', async () => {
    const hang = (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => init.signal?.addEventListener('abort', () => reject(init.signal?.reason)));
    const { http, calls } = client([hang, new Response('ok')], { timeoutMs: 20 });
    expect((await http.get('x', 'https://a.test/')).text()).toBe('ok');
    expect(calls).toHaveLength(2);
    const c = client([hang], { timeoutMs: 20, retry: { maxAttempts: 1 } });
    await expect(c.http.get('x', 'https://a.test/')).rejects.toThrow(/timed out after 20 ms/);
  });

  it('runs the timeout on an injected timer and cancels it after each attempt', async () => {
    const timers: { ms: number; fire: () => void; cancelled: boolean }[] = [];
    const setTimer: SetTimer = (fire, ms) => {
      const timer = { ms, fire, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    };
    // The first attempt hangs until its timer fires; no real time passes.
    const hang = (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        timers[timers.length - 1]?.fire();
      });
    const { http, calls } = client([hang, new Response('ok')], { setTimer, timeoutMs: 5_000 });
    expect((await http.get('x', 'https://a.test/')).text()).toBe('ok');
    expect(calls).toHaveLength(2);
    expect(timers.map((t) => t.ms)).toEqual([5_000, 5_000]);
    expect(timers.every((t) => t.cancelled)).toBe(true);
  });

  it('rejects with the caller abort reason and does not retry', async () => {
    const controller = new AbortController();
    const reason = new Error('stop');
    const hang = (_url: string, init: RequestInit) =>
      new Promise<Response>((_, reject) => {
        init.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        controller.abort(reason);
      });
    const { http, calls } = client([hang, new Response('ok')]);
    await expect(http.get('x', 'https://a.test/', { signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(1);
    await expect(http.get('x', 'https://a.test/', { signal: controller.signal })).rejects.toBe(reason);
    expect(calls).toHaveLength(1);
  });

  it('spaces requests by the rate limit', async () => {
    const { http, time } = client([new Response('1'), new Response('2'), new Response('3')], {
      rateLimits: { fingrid: { requests: 1, intervalMs: 2_000 } },
    });
    await Promise.all([http.get('fingrid', 'https://a.test/1'), http.get('fingrid', 'https://a.test/2'), http.get('fingrid', 'https://a.test/3')]);
    expect(time.state.sleeps).toEqual([2_000, 2_000]);
    expect(http.bucket('other')).toBeUndefined();
  });

  it('rejects an invalid retry policy', () => {
    expect(() => new HttpClient({ retry: { maxAttempts: 0 } })).toThrow(RangeError);
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds and HTTP dates', () => {
    const now = Date.parse('2025-01-01T00:00:00Z');
    expect(parseRetryAfter('120', now)).toBe(120_000);
    expect(parseRetryAfter('Wed, 01 Jan 2025 00:01:00 GMT', now)).toBe(60_000);
    expect(parseRetryAfter('Tue, 31 Dec 2024 00:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter(null, now)).toBeNull();
    expect(parseRetryAfter('soon', now)).toBeNull();
  });
});

describe('TokenBucket', () => {
  it('allows a burst, then refills over time', async () => {
    const time = fakeTime();
    const bucket = new TokenBucket({ requests: 2, intervalMs: 1_000 }, time.now, time.sleep);
    await bucket.acquire();
    await bucket.acquire();
    expect(time.state.sleeps).toEqual([]);
    await bucket.acquire();
    expect(time.state.sleeps).toEqual([500]);
  });

  it('waits out a block', async () => {
    const time = fakeTime();
    const bucket = new TokenBucket({ requests: 10, intervalMs: 1_000 }, time.now, time.sleep);
    bucket.blockUntil(time.state.now + 10_000);
    bucket.blockUntil(time.state.now + 5_000); // an earlier block never shortens the current one
    await bucket.acquire();
    expect(time.state.sleeps).toEqual([10_000]);
  });

  it('rejects when aborted and validates its limit', async () => {
    const time = fakeTime();
    const bucket = new TokenBucket({ requests: 1, intervalMs: 1_000 }, time.now, time.sleep);
    const controller = new AbortController();
    controller.abort(new Error('cancel'));
    await expect(bucket.acquire(controller.signal)).rejects.toThrow('cancel');
    await bucket.acquire(); // the aborted caller took no token
    expect(time.state.sleeps).toEqual([]);
    expect(() => new TokenBucket({ requests: 0, intervalMs: 1 }, time.now, time.sleep)).toThrow(RangeError);
    expect(() => new TokenBucket({ requests: 1, intervalMs: 0 }, time.now, time.sleep)).toThrow(RangeError);
  });
});

describe('masking', () => {
  it('masks sensitive query parameters and keeps their order', () => {
    expect(maskUrl('https://a.test/x?a=1&securityToken=s3cr3t&b=2')).toBe('https://a.test/x?a=1&securityToken=***&b=2');
    expect(maskUrl('https://a.test/x?api_key=k&password=p')).toBe('https://a.test/x?api_key=***&password=***');
    expect(maskUrl('https://a.test/x?documentType=A44')).toBe('https://a.test/x?documentType=A44');
  });

  it('masks user info and unparsable URLs', () => {
    expect(maskUrl('https://user:pass@a.test/')).toBe('https://***:***@a.test/');
    expect(maskUrl('not a url?token=abc&x=1')).toBe('not a url?token=***&x=1');
  });

  it('masks headers', () => {
    expect(maskHeaders({ Authorization: 'Bearer abc', 'X-Api-Key': 'k', Accept: 'json' })).toEqual({
      Authorization: '***',
      'X-Api-Key': '***',
      Accept: 'json',
    });
  });

  it('collects and masks secret values', () => {
    const secrets = collectSecrets('https://a.test/?securityToken=a%2Bb%2Fcd&x=1', { authorization: 'Bearer tok-12345' });
    expect(secrets).toContain('a+b/cd');
    expect(secrets).toContain('tok-12345');
    expect(maskSecrets('echo a+b/cd and Bearer tok-12345', secrets)).toBe('echo *** and ***');
    expect(collectSecrets('https://a.test/?token=abc')).toEqual([]);
  });
});

describe('chunkPeriod', () => {
  const D = 86_400_000;
  const t = (s: string): number => Date.parse(s);

  it('splits by milliseconds', () => {
    expect(chunkPeriod(0, 5 * D, 2 * D)).toEqual([
      { start: 0, end: 2 * D },
      { start: 2 * D, end: 4 * D },
      { start: 4 * D, end: 5 * D },
    ]);
    expect(chunkPeriod(0, 0, D)).toEqual([]);
  });

  it('splits by calendar months counted from the start, clamped', () => {
    const chunks = chunkPeriod(t('2025-01-31T00:00:00Z'), t('2025-04-15T00:00:00Z'), 'P1M');
    expect(chunks.map((c) => new Date(c.end).toISOString().slice(0, 10))).toEqual(['2025-02-28', '2025-03-31', '2025-04-15']);
  });

  it('splits by years for one-year request limits', () => {
    const chunks = chunkPeriod(t('2023-06-01T00:00:00Z'), t('2025-01-01T00:00:00Z'), 'P1Y');
    expect(chunks).toHaveLength(2);
    expect(new Date(chunks[0]!.end).toISOString()).toBe('2024-06-01T00:00:00.000Z');
  });

  it('rejects bad input', () => {
    expect(() => chunkPeriod(2, 1, 1)).toThrow(RangeError);
    expect(() => chunkPeriod(0, 1, 0)).toThrow(RangeError);
    expect(() => chunkPeriod(0, Number.NaN, 1)).toThrow(RangeError);
  });
});

describe('parseRetryAfter strictness', () => {
  it('returns null for anything that is not delay-seconds or an IMF-fixdate', () => {
    for (const v of ['1.5', '-1', 'foo 12', '2025-01-01', '']) expect(parseRetryAfter(v, 0)).toBeNull();
    expect(parseRetryAfter(' 0 ', 0)).toBe(0);
  });
});

describe('TokenBucket queue', () => {
  it('rejects a queued caller as soon as it aborts and keeps serving the others', async () => {
    let now = 0;
    const pending: (() => void)[] = [];
    const sleep: Sleep = (ms, signal) =>
      new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        pending.push(() => {
          now += ms;
          resolve();
        });
      });
    const bucket = new TokenBucket({ requests: 1, intervalMs: 1_000 }, () => now, sleep);
    bucket.blockUntil(5_000);
    const first = bucket.acquire();
    const controller = new AbortController();
    const second = bucket.acquire(controller.signal);
    const third = bucket.acquire();
    controller.abort(new Error('cancelled'));
    await expect(second).rejects.toThrow('cancelled');
    // Release the sleeps one by one until the first and third callers are served.
    for (let i = 0; i < 10 && pending.length > 0; i++) {
      pending.shift()?.();
      await new Promise((r) => setTimeout(r, 0));
    }
    await expect(first).resolves.toBeUndefined();
    await expect(third).resolves.toBeUndefined();
  });

  it('refuses to wait out a block longer than the caller allows', async () => {
    const time = fakeTime(0);
    const bucket = new TokenBucket({ requests: 10, intervalMs: 1_000 }, time.now, time.sleep);
    bucket.blockUntil(60_000);
    await expect(bucket.acquire(undefined, 30_000)).rejects.toMatchObject({ name: 'BucketBlockedError', remainingMs: 60_000 });
    await expect(bucket.acquire(undefined, 60_000)).resolves.toBeUndefined();
    expect(time.state.sleeps).toEqual([60_000]);
  });
});

describe('masking free text', () => {
  it('does not rewrite text that happens to parse as a URL', () => {
    expect(maskText('Error: Something bad')).toBe('Error: Something bad');
  });

  it('keeps the encoding of values that are not secret and masks fragments and sig', () => {
    expect(maskUrl('https://a.test/p?b=c%20d&x=a:b&token=t1')).toBe('https://a.test/p?b=c%20d&x=a:b&token=***');
    expect(maskUrl('https://a.test/cb#access_token=abc&state=1')).toBe('https://a.test/cb#access_token=***&state=1');
    expect(maskUrl('https://blob.test/f?sv=2024&sig=abc%2Bdef')).toBe('https://blob.test/f?sv=2024&sig=***');
  });

  it('stops a masked value at whitespace', () => {
    expect(maskUrl('failed for https://a.test/?token=abc (ECONNRESET)')).toBe('failed for https://a.test/?token=*** (ECONNRESET)');
  });
});

describe('realSleep', () => {
  it('resolves after the delay, also for a negative one', async () => {
    await expect(realSleep(1)).resolves.toBeUndefined();
    await expect(realSleep(-5)).resolves.toBeUndefined();
  });

  it('rejects with the reason when the signal aborts before or during the wait', async () => {
    const before = new AbortController();
    before.abort(new Error('gone'));
    await expect(realSleep(10_000, before.signal)).rejects.toThrow('gone');
    const during = new AbortController();
    const waiting = realSleep(10_000, during.signal);
    during.abort(new Error('stop'));
    await expect(waiting).rejects.toThrow('stop');
  });
});
