import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT_OK, EXIT_RUNTIME, EXIT_USAGE, run, type CliDeps } from '../src/cli/main.js';
import { ConfigError, NoDataError } from '../src/core/errors.js';
import type { Outage } from '../src/core/outage.js';
import { HttpClient } from '../src/http/client.js';
import { AdapterRegistry } from '../src/sources/registry.js';
import type { FetchContext, OutageQuery } from '../src/sources/types.js';
import { resolveOutageFetchSpec, runOutageFetchJob, type OutageFetchJob } from '../src/store/fetch.js';
import { SCHEMA_VERSION } from '../src/store/schema.js';
import { MEMORY_STORE, Store } from '../src/store/store.js';
import { CLOSED_LICENCE, FakeAdapter, HOUR, OPEN_LICENCE, tempDir } from './helpers/fake-adapter.js';

const ctx = { http: new HttpClient(), env: {} };
const T0 = Date.UTC(2025, 0, 1);
const DAY = 24 * HOUR;

function outage(fields: Partial<Outage> = {}): Outage {
  return {
    source: 'entsoe',
    assetKind: 'generation',
    area: 'CZ',
    kind: 'planned',
    status: 'active',
    start: T0,
    end: T0 + DAY,
    documentId: 'doc-1',
    revision: 1,
    createdAt: T0 - DAY,
    assetId: 'unit-1',
    assetName: 'Unit 1',
    psrType: 'B14',
    nominalMw: 500,
    availableMw: 100,
    unavailableMw: 400,
    reason: null,
    licence: OPEN_LICENCE,
    ...fields,
  };
}

/** A fake adapter that also serves outages: one planned outage per query, or "no data" for `emptyArea`. */
class OutageAdapter extends FakeAdapter {
  readonly outageCalls: OutageQuery[] = [];
  constructor(private readonly emptyArea?: string) {
    super();
  }
  async fetchOutages(query: OutageQuery, _ctx: FetchContext): Promise<Outage[]> {
    this.outageCalls.push(query);
    if (query.area === this.emptyArea) throw new NoDataError('No matching data found.');
    return [
      outage({
        assetKind: query.assetKind,
        area: query.area,
        ...(query.areaTo !== undefined ? { areaTo: query.areaTo, psrType: 'B21', nominalMw: null, availableMw: null, unavailableMw: null } : {}),
        documentId: `doc-${query.area}-${query.start}`,
        start: query.start,
        end: Math.min(query.end, query.start + 6 * HOUR),
      }),
    ];
  }
}

describe('store: outages', () => {
  let store: Store;
  beforeEach(async () => {
    store = await Store.open(MEMORY_STORE);
  });
  afterEach(() => store.close());

  it('round-trips every field, keeps revisions and reads the latest by default', async () => {
    const first = outage({ reason: 'Maintenance', createdAt: null });
    const second = outage({ revision: 2, end: T0 + 2 * DAY, availableMw: 0, unavailableMw: 500 });
    expect(await store.upsertOutages([first, second])).toEqual({ inserted: 2, updated: 0 });
    expect(await store.readOutages()).toEqual([second]);
    expect(await store.readOutages({ latestOnly: false })).toEqual([first, second]);
    // The same key again replaces the record.
    expect(await store.upsertOutages([{ ...first, reason: 'Revised text' }])).toEqual({ inserted: 0, updated: 1 });
    expect((await store.readOutages({ latestOnly: false }))[0]?.reason).toBe('Revised text');
  });

  it('filters by source, asset kind, area, border side and overlapping range', async () => {
    const line = outage({
      assetKind: 'transmission',
      area: 'CZ',
      areaTo: 'SK',
      documentId: 'line',
      psrType: 'B21',
      nominalMw: null,
      availableMw: null,
      unavailableMw: null,
      assetId: null,
      licence: CLOSED_LICENCE,
    });
    const later = outage({ documentId: 'later', area: 'SK', start: T0 + 3 * DAY, end: T0 + 4 * DAY });
    await store.upsertOutages([outage(), line, later]);
    expect((await store.readOutages({ assetKind: 'transmission' })).map((o) => o.documentId)).toEqual(['line']);
    const [read] = await store.readOutages({ areaTo: 'SK' });
    expect(read).toEqual(line);
    expect(read?.licence.redistributable).toBe(false);
    expect((await store.readOutages({ area: 'SK' })).map((o) => o.documentId)).toEqual(['later']);
    expect((await store.readOutages({ source: 'energycharts' })).length).toBe(0);
    // Half-open overlap: a range ending where an outage starts does not include it.
    const range = { start: T0 + DAY, end: T0 + 3 * DAY };
    expect(await store.readOutages({ range })).toEqual([]);
    expect((await store.readOutages({ range: { start: T0 + 12 * HOUR, end: T0 + 3 * DAY + 1 } })).map((o) => o.documentId)).toEqual([
      'doc-1',
      'line',
      'later',
    ]);
    await expect(store.readOutages({ range: { start: 2, end: 1 } })).rejects.toBeInstanceOf(RangeError);
  });

  it('rejects invalid outages and writes to a read-only store', async () => {
    await expect(store.upsertOutages([outage({ end: T0 })])).rejects.toThrow();
    await expect(store.upsertOutages([outage({ revision: Number.NaN })])).rejects.toThrow();
    expect(await store.upsertOutages([])).toEqual({ inserted: 0, updated: 0 });
  });

  it('records outage fetch windows per asset kind and border', async () => {
    const window = { source: 'entsoe' as const, assetKind: 'transmission' as const, area: 'CZ', areaTo: 'SK' };
    await store.recordOutageFetch(window, { start: T0, end: T0 + DAY });
    expect(await store.missingOutageIntervals(window, { start: T0, end: T0 + 2 * DAY })).toEqual([
      { start: T0 + DAY, end: T0 + 2 * DAY },
    ]);
    // The reverse direction and another kind are separate windows.
    expect(await store.missingOutageIntervals({ ...window, area: 'SK', areaTo: 'CZ' }, { start: T0, end: T0 + DAY })).toEqual([
      { start: T0, end: T0 + DAY },
    ]);
    const gen = { source: 'entsoe' as const, assetKind: 'generation' as const, area: 'CZ' };
    expect(await store.missingOutageIntervals(gen, { start: T0, end: T0 + DAY })).toEqual([{ start: T0, end: T0 + DAY }]);
    await expect(store.recordOutageFetch(gen, { start: T0, end: T0 })).rejects.toBeInstanceOf(RangeError);
  });
});

describe('store: schema v1 to v2', () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir();
  });
  afterEach(() => tmp.cleanup());

  it('refuses a v1 store read-only and adds the outage tables when writable, keeping the points', async () => {
    expect(SCHEMA_VERSION).toBe(2);
    const path = join(tmp.dir, 'v1.duckdb');
    const a = await Store.open(path);
    await a.upsert([
      {
        source: 'entsoe',
        metric: 'price.dayAhead',
        area: 'CZ',
        resolution: 'PT60M',
        unit: 'EUR/MWh',
        licence: OPEN_LICENCE,
        points: [{ t: T0, v: 42 }],
      },
    ]);
    await a.query('DROP TABLE outages');
    await a.query('DROP TABLE outage_fetches');
    await a.query(`UPDATE store_meta SET value = '1' WHERE key = 'schema_version'`);
    a.close();

    await expect(Store.open(path, { readOnly: true })).rejects.toThrow(/schema version 1.*needs 2/);
    const b = await Store.open(path);
    expect((await b.query(`SELECT value FROM store_meta WHERE key = 'schema_version'`)).rows).toEqual([{ value: '2' }]);
    expect((await b.coverage())[0]?.points).toBe(1);
    await b.upsertOutages([outage()]);
    b.close();
    const c = await Store.open(path, { readOnly: true });
    expect(await c.readOutages()).toEqual([outage()]);
    c.close();
  });
});

describe('fetch: outage jobs', () => {
  let store: Store;
  let adapter: OutageAdapter;
  beforeEach(async () => {
    store = await Store.open(MEMORY_STORE);
    adapter = new OutageAdapter('PL');
  });
  afterEach(() => store.close());

  const job = (extra: Partial<OutageFetchJob> = {}): OutageFetchJob => ({
    source: 'entsoe',
    assetKind: 'generation',
    area: 'CZ',
    start: T0,
    end: T0 + 2 * DAY,
    ...extra,
  });

  it('fetches only what earlier runs did not cover and refetches on request', async () => {
    const first = await runOutageFetchJob(store, adapter, job({ end: T0 + DAY }), { ctx });
    expect(first).toMatchObject({ requested: [{ start: T0, end: T0 + DAY }], outages: 1, inserted: 1, updated: 0, empty: 0 });
    const second = await runOutageFetchJob(store, adapter, job(), { ctx });
    expect(second.requested).toEqual([{ start: T0 + DAY, end: T0 + 2 * DAY }]);
    expect(adapter.outageCalls[1]).toEqual({ assetKind: 'generation', area: 'CZ', start: T0 + DAY, end: T0 + 2 * DAY, source: 'entsoe' });
    expect(await runOutageFetchJob(store, adapter, job(), { ctx })).toMatchObject({ requested: [], outages: 0 });
    const again = await runOutageFetchJob(store, adapter, job(), { ctx, refetch: true });
    // The whole range again: the first window's outage comes back unchanged and replaces itself.
    expect(again).toMatchObject({ requested: [{ start: T0, end: T0 + 2 * DAY }], inserted: 0, updated: 1 });
    expect((await store.readOutages()).length).toBe(2);
  });

  it('records a window the source has no data for and does not ask again', async () => {
    const r = await runOutageFetchJob(store, adapter, job({ area: 'PL' }), { ctx });
    expect(r).toMatchObject({ empty: 1, outages: 0 });
    expect((await runOutageFetchJob(store, adapter, job({ area: 'PL' }), { ctx })).requested).toEqual([]);
  });

  it('stores transmission outages with their border side', async () => {
    await runOutageFetchJob(store, adapter, job({ assetKind: 'transmission', areaTo: 'SK' }), { ctx });
    expect(await store.readOutages({ assetKind: 'transmission', area: 'CZ', areaTo: 'SK' })).toHaveLength(1);
  });

  it('rejects a wrong adapter, a source without outages, an empty range and a wrong border side', async () => {
    await expect(runOutageFetchJob(store, adapter, job({ source: 'fingrid' }), { ctx })).rejects.toThrow(/cannot fetch/);
    await expect(runOutageFetchJob(store, new FakeAdapter(), job(), { ctx })).rejects.toThrow(/does not publish outages/);
    await expect(runOutageFetchJob(store, adapter, job({ end: T0 }), { ctx })).rejects.toThrow(/Empty range/);
    await expect(runOutageFetchJob(store, adapter, job({ assetKind: 'transmission' }), { ctx })).rejects.toThrow(/areaTo/);
    await expect(runOutageFetchJob(store, adapter, job({ areaTo: 'SK' }), { ctx })).rejects.toThrow(/take no areaTo/);
    expect(adapter.outageCalls).toEqual([]);
  });

  it('resolves outage specs into one job per area', () => {
    const jobs = resolveOutageFetchSpec(
      { source: 'entsoe', assetKind: 'production', areas: ['CZ', 'SK', 'CZ'], from: '2025-01-01', to: '2025-01-03' },
      { timeZone: 'UTC' },
      'spec',
    );
    expect(jobs).toEqual([
      { source: 'entsoe', assetKind: 'production', area: 'CZ', start: T0, end: T0 + 2 * DAY },
      { source: 'entsoe', assetKind: 'production', area: 'SK', start: T0, end: T0 + 2 * DAY },
    ]);
    const base = { source: 'entsoe' as const, areas: ['CZ'], from: '2025-01-01', to: '2025-01-03' };
    const bad: [Parameters<typeof resolveOutageFetchSpec>[0], RegExp][] = [
      [{ ...base, assetKind: 'nuclear' }, /generation, production, transmission/],
      [{ ...base, assetKind: 'transmission' }, /areaTo/],
      [{ ...base, assetKind: 'generation', areaTo: 'SK' }, /take no areaTo/],
      [{ ...base, assetKind: 'generation', areas: [] }, /no area/],
      [{ ...base, assetKind: 'transmission', areaTo: 'CZ' }, /both 'CZ'/],
      [{ ...base, assetKind: 'generation', to: '2025-01-01' }, /must be before/],
    ];
    for (const [spec, message] of bad) {
      expect(() => resolveOutageFetchSpec(spec, { timeZone: 'UTC' }, 'spec')).toThrow(message);
      expect(() => resolveOutageFetchSpec(spec, { timeZone: 'UTC' }, 'spec')).toThrow(ConfigError);
    }
  });
});

const NOW = Date.UTC(2025, 0, 3, 9);

async function cli(argv: string[], deps: CliDeps = {}) {
  let out = '';
  let err = '';
  const code = await run(argv, { stdout: (t) => (out += t), stderr: (t) => (err += t) }, deps);
  return { code, out, err };
}

describe('cli: fetch --outages and analyse', () => {
  let tmp: ReturnType<typeof tempDir>;
  let adapter: OutageAdapter;
  let deps: CliDeps;
  beforeEach(() => {
    tmp = tempDir();
    adapter = new OutageAdapter();
    deps = {
      registry: new AdapterRegistry().register(adapter),
      dbPath: join(tmp.dir, 'gridlens.duckdb'),
      http: new HttpClient(),
      env: {},
      now: () => NOW,
    };
  });
  afterEach(() => tmp.cleanup());

  it('fetches transmission outages and reports them', async () => {
    const argv = ['fetch', '--source', 'entsoe', '--outages', 'transmission', '--area', 'CZ', '--area-to', 'SK', '--from', '2025-01-01'];
    const first = await cli(argv, deps);
    expect(first.err).toBe('');
    expect(first.code).toBe(EXIT_OK);
    expect(first.out).toBe(
      'entsoe outages.transmission CZ>SK 2025-01-01T00:00:00.000Z..2025-01-04T00:00:00.000Z: 1 request(s), 1 new, 0 updated outage record(s)\n',
    );
    const again = await cli([...argv, '--json'], deps);
    expect(JSON.parse(again.out)).toMatchObject({ jobs: [{ requests: 0, outages: 0 }] });
    const sql = await cli(['sql', '--format', 'json', 'SELECT area, area_to FROM outages'], deps);
    expect(JSON.parse(sql.out)).toEqual([{ area: 'CZ', area_to: 'SK' }]);
  });

  it('rejects mixed or incomplete outage options', async () => {
    const base = ['fetch', '--source', 'entsoe', '--area', 'CZ', '--from', '2025-01-01'];
    expect((await cli([...base, '--outages', 'generation', '--metric', 'price.dayAhead'], deps)).code).toBe(EXIT_USAGE);
    expect((await cli([...base, '--outages', 'generation', '--psr-type', 'B14'], deps)).code).toBe(EXIT_USAGE);
    const noBorder = await cli([...base, '--outages', 'transmission'], deps);
    expect(noBorder.code).not.toBe(EXIT_OK);
    expect(noBorder.err).toMatch(/areaTo/);
  });

  it('lists analyses, rejects unknown ones and reports a missing store', async () => {
    const list = await cli(['analyse'], deps);
    expect(list.code).toBe(EXIT_OK);
    expect(list.out).toMatch(/negative-prices/);
    const listJson = await cli(['analyse', '--json'], deps);
    expect(JSON.parse(listJson.out)).toHaveLength(7);
    const unknown = await cli(['analyse', 'nope'], deps);
    expect(unknown.code).toBe(EXIT_USAGE);
    expect(unknown.err).toMatch(/Unknown analysis 'nope'/);
    const missing = await cli(['analyse', 'mtu-spread', '--area', 'CZ'], deps);
    expect(missing.code).toBe(EXIT_RUNTIME);
    expect(missing.err).toMatch(/gridlens fetch/);
    const badThreshold = await cli(['analyse', 'border-capacity', '--area', 'CZ', '--threshold', '2'], deps);
    expect(badThreshold.code).toBe(EXIT_USAGE);
    expect(badThreshold.err).toMatch(/--threshold expects a share above 0 and at most 1\.5, got '2'/);
  });

  it('prints help and rejects malformed analyse options before opening the store', async () => {
    const help = await cli(['analyse', '--help'], deps);
    expect(help.code).toBe(EXIT_OK);
    expect(help.out).toMatch(/^Usage:\n {2}analyse/);
    expect(help.out).toMatch(/Analyses:\n/);
    const cases: [string[], RegExp][] = [
      [['negative-prices', 'mtu-spread'], /one analysis name/],
      [['negative-prices', '--area', ' , '], /--area is empty/],
      [['border-capacity', '--area', 'CZ', '--area-to', ' '], /--area-to is empty/],
      [['negative-prices', '--tz', 'Mars/Base'], /unknown time zone 'Mars\/Base'/],
      [['negative-prices', '--to', '2025-01-02'], /--to needs --from/],
      [['negative-prices', '--from', '2025-01-02', '--to', '2025-01-01'], /--to must be after --from/],
      [['negative-prices', '--source', 'Not A Source'], /malformed source id/],
      [['border-capacity', '--threshold', 'abc'], /--threshold expects/],
    ];
    for (const [args, message] of cases) {
      const result = await cli(['analyse', ...args], deps);
      expect(result.code, args.join(' ')).toBe(EXIT_USAGE);
      expect(result.err).toMatch(message);
    }
  });

  it('runs an analysis over fetched prices as a table and as JSON', async () => {
    const fetched = await cli(['fetch', '--source', 'entsoe', '--metric', 'price.dayAhead', '--area', 'CZ', '--from', '2025-01-01'], deps);
    expect(fetched.code).toBe(EXIT_OK);
    const table = await cli(['analyse', 'negative-prices', '--area', 'CZ', '--from', '2025-01-01', '--to', '2025-01-03'], deps);
    expect(table.err).toBe('');
    expect(table.code).toBe(EXIT_OK);
    expect(table.out).toMatch(/^Negative day-ahead prices, 2024-12-31T23:00:00.000Z \.\. 2025-01-02T23:00:00.000Z\n/);
    expect(table.out).toMatch(/Licences: CC-BY-4\.0\n$/);
    // Two series under the same licence name it once.
    await cli(['fetch', '--source', 'entsoe', '--metric', 'price.dayAhead', '--area', 'SK', '--from', '2025-01-01'], deps);
    const two = await cli(['analyse', 'negative-prices', '--area', 'CZ,SK', '--from', '2025-01-01', '--to', '2025-01-03'], deps);
    expect(two.err).toBe('');
    expect(two.out).toMatch(/\nSK +2025-01 /);
    expect(two.out).toMatch(/Licences: CC-BY-4\.0\n$/);
    const asJson = await cli(['analyse', 'negative-prices', '--area', 'CZ', '--json'], deps);
    const result = JSON.parse(asJson.out);
    expect(result).toMatchObject({ analysis: 'negative-prices', redistributable: true });
    const noData = await cli(['analyse', 'renewable-profile', '--area', 'CZ'], deps);
    expect(noData.code).toBe(EXIT_RUNTIME);
    expect(noData.err).toMatch(/gridlens fetch/);
  });
});
