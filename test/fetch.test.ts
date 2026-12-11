import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../src/core/errors.js';
import { HttpClient } from '../src/http/client.js';
import { parseFetchConfig, resolveFetchSpec, runFetchJob, type FetchJob } from '../src/store/fetch.js';
import { MEMORY_STORE, Store } from '../src/store/store.js';
import { FakeAdapter, HOUR, MTU_SWITCH, QUARTER, value } from './helpers/fake-adapter.js';

const ctx = { http: new HttpClient(), env: {} };
const T0 = Date.UTC(2025, 0, 1);
const DAY = 24 * HOUR;

function job(start: number, end: number, extra: Partial<FetchJob> = {}): FetchJob {
  return { source: 'entsoe', metric: 'price.dayAhead', area: 'CZ', start, end, ...extra };
}

describe('fetch: incremental runs', () => {
  let store: Store;
  let adapter: FakeAdapter;
  beforeEach(async () => {
    store = await Store.open(MEMORY_STORE);
    adapter = new FakeAdapter();
  });
  afterEach(() => store.close());

  it('fetches the whole range once and nothing on the second run', async () => {
    const first = await runFetchJob(store, adapter, job(T0, T0 + 2 * DAY), { ctx });
    expect(first).toMatchObject({ requested: [{ start: T0, end: T0 + 2 * DAY }], inserted: 48, updated: 0, empty: 0 });
    const second = await runFetchJob(store, adapter, job(T0, T0 + 2 * DAY), { ctx });
    expect(second).toMatchObject({ requested: [], inserted: 0, updated: 0 });
    expect(adapter.calls).toHaveLength(1);
  });

  it('requests only the missing parts when the range grows on both sides and has a hole', async () => {
    await runFetchJob(store, adapter, job(T0 + DAY, T0 + 2 * DAY), { ctx });
    await runFetchJob(store, adapter, job(T0 + 3 * DAY, T0 + 4 * DAY), { ctx });
    adapter.calls.length = 0;
    const r = await runFetchJob(store, adapter, job(T0, T0 + 5 * DAY), { ctx });
    expect(r.requested).toEqual([
      { start: T0, end: T0 + DAY },
      { start: T0 + 2 * DAY, end: T0 + 3 * DAY },
      { start: T0 + 4 * DAY, end: T0 + 5 * DAY },
    ]);
    expect(adapter.calls.map((c) => [c.start, c.end])).toEqual(r.requested.map((i) => [i.start, i.end]));
    expect(r.inserted).toBe(72);
    expect((await store.coverage())[0]).toMatchObject({ first: T0, last: T0 + 5 * DAY - HOUR, points: 120 });
  });

  it('refetch asks for the whole range again and updates revised values', async () => {
    await runFetchJob(store, adapter, job(T0, T0 + DAY), { ctx });
    adapter.options.offset = 1000;
    const r = await runFetchJob(store, adapter, job(T0, T0 + DAY), { ctx, refetch: true });
    expect(r).toMatchObject({ requested: [{ start: T0, end: T0 + DAY }], inserted: 0, updated: 24 });
    const s = (await store.readSeries((await store.coverage())[0]!))!;
    expect(s.points[5]?.v).toBe(value(T0 + 5 * HOUR, 1000));
  });

  it('counts "no data" answers as empty, not as a failure', async () => {
    const quiet = new FakeAdapter({ dataFrom: T0 + DAY });
    const r = await runFetchJob(store, quiet, job(T0, T0 + DAY), { ctx });
    expect(r).toMatchObject({ empty: 1, series: 0, inserted: 0 });
    expect(await store.coverage()).toEqual([]);
    // Nothing was stored, so the range is asked for again next time.
    expect((await runFetchJob(store, quiet, job(T0, T0 + DAY), { ctx })).requested).toHaveLength(1);
  });

  it('keeps earlier intervals when a later request fails', async () => {
    await runFetchJob(store, adapter, job(T0 + DAY, T0 + 2 * DAY), { ctx });
    let calls = 0;
    const flaky = new FakeAdapter();
    const original = flaky.fetch.bind(flaky);
    flaky.fetch = async (q, c) => {
      if (calls++ === 1) throw new Error('boom');
      return original(q, c);
    };
    await expect(runFetchJob(store, flaky, job(T0, T0 + 3 * DAY), { ctx })).rejects.toThrow('boom');
    expect((await store.coverage())[0]).toMatchObject({ first: T0, points: 48 });
  });

  it('stores both resolutions across the switch to 15-minute day-ahead products', async () => {
    const r = await runFetchJob(store, adapter, job(MTU_SWITCH - DAY, MTU_SWITCH + DAY), { ctx });
    expect(r).toMatchObject({ series: 2, inserted: 24 + 96 });
    const cov = await store.coverage();
    expect(cov.map((c) => [c.resolution, c.points, c.first, c.last])).toEqual([
      ['PT15M', 96, MTU_SWITCH, MTU_SWITCH + DAY - QUARTER],
      ['PT60M', 24, MTU_SWITCH - DAY, MTU_SWITCH - HOUR],
    ]);
    // Coverage spans the resolution change without a seam.
    expect((await runFetchJob(store, adapter, job(MTU_SWITCH - DAY, MTU_SWITCH + DAY), { ctx })).requested).toEqual([]);
  });

  it('treats a psrType-less request as covering every production type', async () => {
    const r = await runFetchJob(store, adapter, job(T0, T0 + DAY, { metric: 'generation.actual' }), { ctx });
    expect(r).toMatchObject({ series: 2, inserted: 48 });
    const one = await runFetchJob(store, adapter, job(T0, T0 + DAY, { metric: 'generation.actual', psrType: 'B16' }), {
      ctx,
    });
    expect(one.requested).toEqual([]);
    const other = await runFetchJob(
      store,
      adapter,
      job(T0, T0 + DAY, { metric: 'generation.actual', psrType: 'B01' }),
      { ctx },
    );
    expect(other.requested).toHaveLength(1);
  });

  it('rejects an adapter of another source and an empty range', async () => {
    await expect(runFetchJob(store, new FakeAdapter({ id: 'fingrid' }), job(T0, T0 + DAY), { ctx })).rejects.toThrow(
      ConfigError,
    );
    await expect(runFetchJob(store, adapter, job(T0, T0), { ctx })).rejects.toThrow(ConfigError);
  });

  it.each([
    ['spring forward, quarter-hours', '2026-03-29', 'PT15M', 92],
    ['fall back, quarter-hours', '2025-10-26', 'PT15M', 100],
  ])('stores a whole Brussels delivery day on DST day (%s)', async (_name, day, res, n) => {
    const [j] = resolveFetchSpec(
      { source: 'entsoe', metric: 'price.dayAhead', areas: ['CZ'], from: day, to: nextDay(day) },
      { timeZone: 'Europe/Brussels' },
    );
    const r = await runFetchJob(store, adapter, j!, { ctx });
    expect(r.inserted).toBe(n);
    const cov = (await store.coverage())[0]!;
    expect(cov).toMatchObject({ resolution: res, points: n, first: j!.start, last: j!.end - QUARTER });
  });

  it('stores 23 hourly points on the spring-forward day before the MTU switch', async () => {
    const [j] = resolveFetchSpec(
      { source: 'entsoe', metric: 'load.actual', areas: ['CZ'], from: '2025-03-30', to: '2025-03-31' },
      { timeZone: 'Europe/Brussels' },
    );
    expect(j!.end - j!.start).toBe(23 * HOUR);
    expect((await runFetchJob(store, adapter, j!, { ctx })).inserted).toBe(23);
  });
});

function nextDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

describe('fetch: resolving specs', () => {
  const now = Date.UTC(2025, 5, 15, 12);

  it('expands areas into jobs, normalises codes and defaults `to` to tomorrow', () => {
    const jobs = resolveFetchSpec(
      { source: 'entsoe', metric: 'generation.actual', areas: ['cz', 'de-lu', 'CZ'], psrType: 'b16', from: '2025-06-01' },
      { now },
    );
    expect(jobs).toEqual([
      { source: 'entsoe', metric: 'generation.actual', area: 'CZ', psrType: 'B16', start: Date.UTC(2025, 5, 1), end: Date.UTC(2025, 5, 16) },
      { source: 'entsoe', metric: 'generation.actual', area: 'DE-LU', psrType: 'B16', start: Date.UTC(2025, 5, 1), end: Date.UTC(2025, 5, 16) },
    ]);
  });

  it('reads plain dates in the given time zone and instants as they are', () => {
    const [j] = resolveFetchSpec(
      { source: 'entsoe', metric: 'price.dayAhead', areas: ['CZ'], from: '2025-06-01', to: '2025-06-02T06:00:00+02:00' },
      { timeZone: 'Europe/Prague', now },
    );
    expect(j).toMatchObject({ start: Date.UTC(2025, 4, 31, 22), end: Date.UTC(2025, 5, 2, 4) });
  });

  it('accepts directional and synchronous-area metrics', () => {
    expect(
      resolveFetchSpec({ source: 'entsoe', metric: 'flow.physical', areas: ['CZ'], areaTo: 'de-lu', from: '2025-06-01' }, { now })[0],
    ).toMatchObject({ area: 'CZ', areaTo: 'DE-LU' });
    expect(
      resolveFetchSpec({ source: 'fingrid', metric: 'frequency', areas: ['nordic'], from: '2025-06-01' }, { now })[0],
    ).toMatchObject({ area: 'NORDIC' });
  });

  it.each([
    [{ source: 'nope' }, /unknown source/],
    [{ metric: 'nope' }, /unknown metric/],
    [{ areas: [] }, /no area/],
    [{ areas: ['XX'] }, /not a known bidding zone/],
    [{ metric: 'flow.physical' }, /areaTo is missing/],
    [{ areaTo: 'DE-LU' }, /not directional/],
    [{ psrType: 'solar' }, /psrType/],
    [{ from: 'yesterday' }, /from/],
    [{ from: '2025-06-02', to: '2025-06-01' }, /must be before/],
    [{ metric: 'frequency', areas: ['CZ'] }, /not a synchronous area/],
  ])('rejects %j', (patch, message) => {
    const spec = { source: 'entsoe', metric: 'price.dayAhead', areas: ['CZ'], from: '2025-06-01', ...patch };
    expect(() => resolveFetchSpec(spec, { now, sources: ['entsoe', 'fingrid'] })).toThrow(message);
  });

  it('checks only the syntax of the source id when no known sources are given', () => {
    const spec = { metric: 'price.dayAhead', areas: ['CZ'], from: '2025-06-01' };
    expect(resolveFetchSpec({ ...spec, source: 'nope' }, { now })).toHaveLength(1);
    expect(() => resolveFetchSpec({ ...spec, source: 'No Pe' }, { now })).toThrow(/unknown source/);
  });

  it('rejects an unknown time zone', () => {
    expect(() =>
      resolveFetchSpec({ source: 'entsoe', metric: 'price.dayAhead', areas: ['CZ'], from: '2025-06-01' }, { timeZone: 'Mars/Base' }),
    ).toThrow(/time zone/);
  });
});

describe('fetch: config files', () => {
  const now = Date.UTC(2025, 5, 15, 12);

  it('applies top-level defaults and lets entries override them', () => {
    const jobs = parseFetchConfig(
      JSON.stringify({
        timeZone: 'Europe/Brussels',
        from: '2025-06-01',
        to: '2025-06-03',
        fetch: [
          { source: 'entsoe', metric: 'price.dayAhead', areas: ['CZ', 'DE-LU'] },
          { source: 'entsoe', metric: 'flow.physical', area: 'CZ', areaTo: 'DE-LU', from: '2025-06-02', to: '2025-06-02T12:00:00Z' },
        ],
      }),
      { now },
    );
    expect(jobs.map((j) => [j.metric, j.area, j.start, j.end])).toEqual([
      ['price.dayAhead', 'CZ', Date.UTC(2025, 4, 31, 22), Date.UTC(2025, 5, 2, 22)],
      ['price.dayAhead', 'DE-LU', Date.UTC(2025, 4, 31, 22), Date.UTC(2025, 5, 2, 22)],
      ['flow.physical', 'CZ', Date.UTC(2025, 5, 1, 22), Date.UTC(2025, 5, 2, 12)],
    ]);
  });

  it('lets an explicit time zone (--tz) override the one in the file', () => {
    const [j] = parseFetchConfig(
      JSON.stringify({
        timeZone: 'Europe/Brussels',
        fetch: [{ source: 'entsoe', metric: 'price.dayAhead', area: 'CZ', from: '2025-06-01', to: '2025-06-02' }],
      }),
      { timeZone: 'UTC' },
    );
    expect(j).toMatchObject({ start: Date.UTC(2025, 5, 1), end: Date.UTC(2025, 5, 2) });
  });

  it('uses UTC for plain dates when the file names no time zone', () => {
    const [j] = parseFetchConfig(
      JSON.stringify({ fetch: [{ source: 'entsoe', metric: 'price.dayAhead', area: 'CZ', from: '2025-06-01', to: '2025-06-02' }] }),
    );
    expect(j).toMatchObject({ start: Date.UTC(2025, 5, 1), end: Date.UTC(2025, 5, 2) });
  });

  it.each([
    ['not json', /not valid JSON/],
    ['[]', /JSON object/],
    ['{"fetch": []}', /non-empty 'fetch'/],
    ['{"fetch": [1]}', /must be an object/],
    ['{"from": "2025-06-01", "fetch": [{"source": "entsoe", "metric": "price.dayAhead", "area": "CZ", "extra": 1}]}', /unknown field 'extra'/],
    ['{"from": "2025-06-01", "fetch": [{"source": "entsoe", "metric": "price.dayAhead"}]}', /exactly one of 'area' or 'areas'/],
    ['{"from": "2025-06-01", "fetch": [{"source": "entsoe", "metric": "price.dayAhead", "area": "CZ", "areas": ["CZ"]}]}', /exactly one/],
    ['{"from": "2025-06-01", "fetch": [{"source": "entsoe", "metric": "price.dayAhead", "areas": "CZ"}]}', /array of strings/],
    ['{"fetch": [{"source": "entsoe", "metric": "price.dayAhead", "area": "CZ"}]}', /'from' is missing/],
    ['{"from": 20250601, "fetch": [{"source": "entsoe", "metric": "price.dayAhead", "area": "CZ"}]}', /must be a string/],
    ['{"from": "2025-06-01", "fetch": [{"metric": "price.dayAhead", "area": "CZ"}]}', /'source' is missing/],
    ['{"from": "2025-06-01", "fetch": [{"source": "entsoe", "metric": "price.dayAhead", "area": "XX"}]}', /fetch\[0\]: area 'XX'/],
  ])('rejects %s', (text, message) => {
    expect(() => parseFetchConfig(text, { now })).toThrow(ConfigError);
    expect(() => parseFetchConfig(text, { now })).toThrow(message);
  });
});
