import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, ParseError } from '../src/core/errors.js';
import type { Series } from '../src/core/series.js';
import { MIGRATIONS, SCHEMA_VERSION } from '../src/store/schema.js';
import { MEMORY_STORE, Store, type StoreReader } from '../src/store/store.js';
import { CLOSED_LICENCE, HOUR, OPEN_LICENCE, QUARTER, tempDir } from './helpers/fake-adapter.js';

const T0 = Date.UTC(2025, 0, 1);
const DAY = 24 * HOUR;

function hourly(start: number, n: number, v: (i: number) => number | null = (i) => i, extra: Partial<Series> = {}): Series {
  return {
    source: 'entsoe',
    metric: 'price.dayAhead',
    area: 'CZ',
    resolution: 'PT60M',
    unit: 'EUR/MWh',
    licence: OPEN_LICENCE,
    points: Array.from({ length: n }, (_, i) => ({ t: start + i * HOUR, v: v(i) })),
    ...extra,
  };
}

const CZ = { source: 'entsoe', metric: 'price.dayAhead', area: 'CZ' } as const;

describe('store: upsert and coverage', () => {
  let store: Store;
  beforeEach(async () => {
    store = await Store.open(MEMORY_STORE, { now: () => T0 + 1000 });
  });
  afterEach(() => store.close());

  it('starts empty', async () => {
    expect(await store.coverage()).toEqual([]);
    expect((await store.query('SELECT count(*) AS n FROM points')).rows).toEqual([{ n: 0 }]);
  });

  it('inserts points and reports coverage per series key', async () => {
    const r = await store.upsert([hourly(T0, 24)]);
    expect(r).toEqual({ series: 1, inserted: 24, updated: 0 });
    const cov = await store.coverage();
    expect(cov).toHaveLength(1);
    expect(cov[0]).toMatchObject({
      key: 'entsoe|price.dayAhead|CZ|||PT60M',
      source: 'entsoe',
      area: 'CZ',
      resolution: 'PT60M',
      unit: 'EUR/MWh',
      first: T0,
      last: T0 + 23 * HOUR,
      points: 24,
      nulls: 0,
      licence: OPEN_LICENCE,
      lastFetchedAt: T0 + 1000,
    });
    expect(cov[0]?.areaTo).toBeUndefined();
    expect(cov[0]?.psrType).toBeUndefined();
  });

  it('replaces points with the same key instead of duplicating them', async () => {
    await store.upsert([hourly(T0, 24)]);
    const r = await store.upsert([hourly(T0 + 12 * HOUR, 24, (i) => 100 + i)]);
    expect(r).toEqual({ series: 1, inserted: 12, updated: 12 });
    const rows = (await store.query(`SELECT count(*) AS n, max(value) AS mx FROM points`)).rows;
    expect(rows).toEqual([{ n: 36, mx: 123 }]);
    const s = (await store.readSeries((await store.coverage())[0]!))!;
    expect(s.points[11]).toEqual({ t: T0 + 11 * HOUR, v: 11 });
    expect(s.points[12]).toEqual({ t: T0 + 12 * HOUR, v: 100 });
  });

  it('lets the later series win when one call holds the same point twice', async () => {
    const r = await store.upsert([hourly(T0, 2, () => 1), hourly(T0, 2, () => 2)]);
    expect(r).toEqual({ series: 2, inserted: 2, updated: 0 });
    expect((await store.query('SELECT DISTINCT value FROM points')).rows).toEqual([{ value: 2 }]);
  });

  it('stores null values as gaps reported by the source', async () => {
    await store.upsert([hourly(T0, 4, (i) => (i === 2 ? null : i))]);
    expect((await store.coverage())[0]).toMatchObject({ points: 4, nulls: 1 });
    const s = (await store.readSeries((await store.coverage())[0]!))!;
    expect(s.points[2]).toEqual({ t: T0 + 2 * HOUR, v: null });
  });

  it('keeps series with different keys apart (areaTo, psrType, resolution)', async () => {
    await store.upsert([
      hourly(T0, 2),
      hourly(T0, 2, undefined, { metric: 'flow.physical', unit: 'MW', areaTo: 'DE-LU' }),
      hourly(T0, 2, undefined, { metric: 'generation.actual', unit: 'MW', psrType: 'B16' }),
      { ...hourly(T0, 0), resolution: 'PT15M', points: [{ t: T0, v: 1 }, { t: T0 + QUARTER, v: 2 }] },
    ]);
    const keys = (await store.coverage()).map((c) => c.key);
    expect(keys).toEqual([
      'entsoe|flow.physical|CZ|DE-LU||PT60M',
      'entsoe|generation.actual|CZ||B16|PT60M',
      'entsoe|price.dayAhead|CZ|||PT15M',
      'entsoe|price.dayAhead|CZ|||PT60M',
    ]);
  });

  it('marks a series not redistributable when any stored point is not', async () => {
    await store.upsert([hourly(T0, 4)]);
    await store.upsert([hourly(T0 + 4 * HOUR, 2, undefined, { licence: CLOSED_LICENCE })]);
    const cov = (await store.coverage())[0]!;
    expect(cov.licence.redistributable).toBe(false);
    expect(cov.licence.id).toBe('RESTRICTED');
  });

  it('rejects invalid series without writing anything', async () => {
    const bad = hourly(T0, 3);
    bad.points = [bad.points[1]!, bad.points[0]!];
    await expect(store.upsert([hourly(T0 + DAY, 2), bad])).rejects.toBeInstanceOf(ParseError);
    expect(await store.coverage()).toEqual([]);
  });

  it('accepts an empty upsert', async () => {
    expect(await store.upsert([])).toEqual({ series: 0, inserted: 0, updated: 0 });
    expect(await store.upsert([hourly(T0, 0)])).toEqual({ series: 1, inserted: 0, updated: 0 });
  });

  it('returns query results as plain JSON values', async () => {
    await store.upsert([hourly(T0, 1)]);
    const r = await store.query(
      `SELECT ts, value, 9007199254740993::BIGINT AS big, DATE '2025-01-02' AS d, redistributable FROM points`,
    );
    expect(r.columns).toEqual(['ts', 'value', 'big', 'd', 'redistributable']);
    expect(r.rows).toEqual([{ ts: '2025-01-01T00:00:00.000Z', value: 0, big: '9007199254740993', d: '2025-01-02', redistributable: true }]);
  });

  it('serialises concurrent calls on the one connection', async () => {
    await Promise.all(Array.from({ length: 5 }, (_, i) => store.upsert([hourly(T0 + i * DAY, 24)])));
    expect((await store.coverage())[0]?.points).toBe(120);
  });
});

describe('store: covered and missing intervals', () => {
  let store: Store;
  beforeEach(async () => {
    store = await Store.open(MEMORY_STORE);
  });
  afterEach(() => store.close());

  it('reports the whole range missing in an empty store', async () => {
    expect(await store.missingIntervals(CZ, { start: T0, end: T0 + DAY })).toEqual([{ start: T0, end: T0 + DAY }]);
  });

  it('finds interior gaps and clips to the range', async () => {
    await store.upsert([hourly(T0, 6), hourly(T0 + 10 * HOUR, 20)]);
    const range = { start: T0 + 2 * HOUR, end: T0 + 2 * DAY };
    expect(await store.coveredIntervals(CZ, range)).toEqual([
      { start: T0 + 2 * HOUR, end: T0 + 6 * HOUR },
      { start: T0 + 10 * HOUR, end: T0 + 30 * HOUR },
    ]);
    expect(await store.missingIntervals(CZ, range)).toEqual([
      { start: T0 + 6 * HOUR, end: T0 + 10 * HOUR },
      { start: T0 + 30 * HOUR, end: T0 + 2 * DAY },
    ]);
  });

  it('counts a point stored just before the range as covering its period', async () => {
    await store.upsert([hourly(T0, 1)]);
    expect(await store.missingIntervals(CZ, { start: T0 + 30 * 60_000, end: T0 + 2 * HOUR })).toEqual([
      { start: T0 + HOUR, end: T0 + 2 * HOUR },
    ]);
  });

  it('merges resolutions: hourly then quarter-hourly covers without a seam', async () => {
    const switchAt = T0 + 6 * HOUR;
    await store.upsert([
      hourly(T0, 6),
      { ...hourly(T0, 0), resolution: 'PT15M', points: Array.from({ length: 8 }, (_, i) => ({ t: switchAt + i * QUARTER, v: i })) },
    ]);
    expect(await store.missingIntervals(CZ, { start: T0, end: T0 + 8 * HOUR })).toEqual([]);
    expect(await store.missingIntervals(CZ, { start: T0, end: T0 + 9 * HOUR })).toEqual([
      { start: T0 + 8 * HOUR, end: T0 + 9 * HOUR },
    ]);
  });

  it('counts null values as covered', async () => {
    await store.upsert([hourly(T0, 3, () => null)]);
    expect(await store.missingIntervals(CZ, { start: T0, end: T0 + 3 * HOUR })).toEqual([]);
  });

  it('matches any production type unless one is asked for', async () => {
    await store.upsert([hourly(T0, 24, undefined, { metric: 'generation.actual', unit: 'MW', psrType: 'B16' })]);
    const gen = { source: 'entsoe', metric: 'generation.actual', area: 'CZ' } as const;
    const range = { start: T0, end: T0 + DAY };
    expect(await store.missingIntervals(gen, range)).toEqual([]);
    expect(await store.missingIntervals({ ...gen, psrType: 'B19' }, range)).toEqual([range]);
  });

  it('does not mix areas, directions or sources', async () => {
    await store.upsert([hourly(T0, 24, undefined, { metric: 'flow.physical', unit: 'MW', areaTo: 'DE-LU' })]);
    const flow = { source: 'entsoe', metric: 'flow.physical', area: 'CZ' } as const;
    const range = { start: T0, end: T0 + DAY };
    expect(await store.missingIntervals({ ...flow, areaTo: 'DE-LU' }, range)).toEqual([]);
    expect(await store.missingIntervals({ ...flow, areaTo: 'PL' }, range)).toEqual([range]);
    expect(await store.missingIntervals({ ...flow, area: 'DE-LU', areaTo: 'CZ' }, range)).toEqual([range]);
    expect(await store.missingIntervals({ ...flow, source: 'energy-charts', areaTo: 'DE-LU' }, range)).toEqual([range]);
  });

  it('handles calendar resolutions by their local period length', async () => {
    // Installed capacity, yearly: one point at local new year 2025 in Brussels covers the whole year.
    const year = Date.UTC(2024, 11, 31, 23);
    await store.upsert([
      { ...hourly(T0, 0), metric: 'capacity.installed', unit: 'MW', resolution: 'P1Y', points: [{ t: year, v: 1 }] },
    ]);
    const cap = { source: 'entsoe', metric: 'capacity.installed', area: 'CZ' } as const;
    const end2025 = Date.UTC(2025, 11, 31, 23);
    expect(await store.missingIntervals(cap, { start: Date.UTC(2025, 5, 1), end: end2025 })).toEqual([]);
    expect(await store.missingIntervals(cap, { start: year, end: end2025 + DAY })).toEqual([
      { start: end2025, end: end2025 + DAY },
    ]);
  });

  it('reads calendar periods in the area zone when the point starts on its boundary', async () => {
    // Fingrid-style monthly point for FI: May starts at Helsinki midnight, 2025-04-30T21:00Z, and ends 2025-05-31T21:00Z.
    const may = Date.UTC(2025, 3, 30, 21);
    const june = Date.UTC(2025, 4, 31, 21);
    const base = { ...hourly(T0, 0), source: 'fingrid', area: 'FI', metric: 'capacity.installed', unit: 'MW' } as const;
    await store.upsert([{ ...base, resolution: 'P1M', points: [{ t: may, v: 1 }] }]);
    const sel = { source: 'fingrid', metric: 'capacity.installed', area: 'FI' } as const;
    expect(await store.missingIntervals(sel, { start: may, end: june })).toEqual([]);
    expect(await store.missingIntervals(sel, { start: may, end: june + HOUR })).toEqual([{ start: june, end: june + HOUR }]);
  });

  it('rejects a reversed range', async () => {
    await expect(async () => store.coveredIntervals(CZ, { start: T0 + 1, end: T0 })).rejects.toBeInstanceOf(RangeError);
  });
});

describe('store: reading series (StoreReader)', () => {
  let store: Store;
  let reader: StoreReader;
  beforeEach(async () => {
    store = await Store.open(MEMORY_STORE);
    reader = store;
    await store.upsert([
      hourly(T0, 6),
      hourly(T0, 2, (i) => i + 100, { psrType: 'B16', metric: 'generation.actual', unit: 'MW' }),
    ]);
  });
  afterEach(() => store.close());

  it('reads a series by its exact key, optionally within a range', async () => {
    const key = { ...CZ, resolution: 'PT60M' } as const;
    const all = await reader.readSeries(key);
    expect(all).toMatchObject({ ...key, unit: 'EUR/MWh', licence: OPEN_LICENCE });
    expect(all?.points).toHaveLength(6);
    expect(all).not.toHaveProperty('psrType');
    const part = await reader.readSeries(key, { start: T0 + HOUR, end: T0 + 3 * HOUR });
    expect(part?.points.map((p) => p.t)).toEqual([T0 + HOUR, T0 + 2 * HOUR]);
    expect((await reader.readSeries(key, { start: T0 + DAY, end: T0 + 2 * DAY }))?.points).toEqual([]);
  });

  it('matches psrType exactly and returns undefined for a series that is not stored', async () => {
    const gen = { source: 'entsoe', metric: 'generation.actual', area: 'CZ', resolution: 'PT60M' } as const;
    expect(await reader.readSeries(gen)).toBeUndefined();
    expect((await reader.readSeries({ ...gen, psrType: 'B16' }))?.points.map((p) => p.v)).toEqual([100, 101]);
    expect(await reader.readSeries({ ...CZ, resolution: 'PT15M' })).toBeUndefined();
  });

  it('rejects a reversed range', async () => {
    await expect(reader.readSeries({ ...CZ, resolution: 'PT60M' }, { start: T0 + 1, end: T0 })).rejects.toBeInstanceOf(
      RangeError,
    );
  });
});

describe('store: files', () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir();
  });
  afterEach(() => tmp.cleanup());

  it('creates the parent directory and persists across reopen; the file is released on close', async () => {
    const path = join(tmp.dir, 'nested', 'dir', 'g.duckdb');
    const a = await Store.open(path);
    await a.upsert([hourly(T0, 3)]);
    a.close();
    a.close();
    expect(existsSync(path)).toBe(true);
    const b = await Store.open(path, { readOnly: true });
    expect((await b.coverage())[0]?.points).toBe(3);
    await expect(b.upsert([hourly(T0, 1)])).rejects.toBeInstanceOf(ConfigError);
    await expect(b.query('DELETE FROM points')).rejects.toThrow(/read-only/i);
    b.close();
    await expect(b.coverage()).rejects.toThrow(/closed/);
  });

  it('records the schema version and opens a store of the current schema both ways', async () => {
    expect(MIGRATIONS).toHaveLength(SCHEMA_VERSION);
    const path = join(tmp.dir, 'g.duckdb');
    const a = await Store.open(path);
    await a.upsert([hourly(T0, 3)]);
    expect((await a.query(`SELECT value FROM store_meta WHERE key = 'schema_version'`)).rows).toEqual([
      { value: String(SCHEMA_VERSION) },
    ]);
    a.close();
    const b = await Store.open(path);
    expect((await b.coverage())[0]?.points).toBe(3);
    b.close();
    const c = await Store.open(path, { readOnly: true });
    expect((await c.coverage())[0]?.points).toBe(3);
    c.close();
  });

  it('migrates an older store when writable and refuses it read-only', async () => {
    const path = join(tmp.dir, 'old.duckdb');
    const a = await Store.open(path);
    await a.upsert([hourly(T0, 2)]);
    await a.query(`UPDATE store_meta SET value = '0' WHERE key = 'schema_version'`);
    a.close();
    await expect(Store.open(path, { readOnly: true })).rejects.toThrow(new RegExp(`schema version 0.*needs ${SCHEMA_VERSION}`));
    const b = await Store.open(path);
    expect((await b.query(`SELECT value FROM store_meta`)).rows).toEqual([{ value: String(SCHEMA_VERSION) }]);
    expect((await b.coverage())[0]?.points).toBe(2);
    b.close();
    const c = await Store.open(path, { readOnly: true });
    c.close();
  });

  it('refuses a store from a newer gridlens, writable or not', async () => {
    const path = join(tmp.dir, 'new.duckdb');
    const a = await Store.open(path);
    await a.query(`UPDATE store_meta SET value = '${SCHEMA_VERSION + 1}' WHERE key = 'schema_version'`);
    a.close();
    await expect(Store.open(path)).rejects.toBeInstanceOf(ConfigError);
    await expect(Store.open(path, { readOnly: true })).rejects.toThrow(/newer than this gridlens/);
  });

  it('refuses read-only a file without a schema version and migrates it writable', async () => {
    const path = join(tmp.dir, 'bare.duckdb');
    const a = await Store.open(path);
    await a.query('DROP VIEW coverage');
    await a.query('DROP TABLE points');
    await a.query('DROP TABLE outages');
    await a.query('DROP TABLE outage_fetches');
    await a.query('DROP TABLE store_meta');
    a.close();
    await expect(Store.open(path, { readOnly: true })).rejects.toThrow(/no schema version/);
    const b = await Store.open(path);
    expect((await b.query(`SELECT value FROM store_meta`)).rows).toEqual([{ value: String(SCHEMA_VERSION) }]);
    b.close();
  });

  it('refuses to migrate a database that has tables but no schema version', async () => {
    const path = join(tmp.dir, 'foreign.duckdb');
    const a = await Store.open(path);
    await a.query('DROP TABLE store_meta');
    await a.query('CREATE TABLE notes (x INTEGER)');
    a.close();
    await expect(Store.open(path)).rejects.toThrow(/not a gridlens store/);
  });

  it('writes the points of chosen series to Parquet and CSV', async () => {
    const store = await Store.open(MEMORY_STORE);
    await store.upsert([hourly(T0, 2), hourly(T0, 3, (i) => i, { area: 'SK' })]);
    const csv = join(tmp.dir, "it's.csv");
    await store.copyPoints(csv, 'csv', [{ ...CZ, resolution: 'PT60M' }]);
    const lines = readFileSync(csv, 'utf8').trimEnd().split(/\r?\n/);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/^entsoe,price\.dayAhead,CZ,,,PT60M,EUR\/MWh,2025-01-01T00:00:00\.000Z,0\.0,/);
    await store.copyPoints(csv, 'csv', []);
    expect(readFileSync(csv, 'utf8').trimEnd().split(/\r?\n/)).toHaveLength(1);
    const parquet = join(tmp.dir, 'all.parquet');
    await store.copyPoints(parquet, 'parquet');
    const n = await store.query(`SELECT count(*) AS n FROM read_parquet('${parquet.replaceAll("'", "''")}')`);
    expect(n.rows).toEqual([{ n: 5 }]);
    store.close();
  });

  it('fails with ConfigError when a read-only store does not exist', async () => {
    await expect(Store.open(join(tmp.dir, 'missing.duckdb'), { readOnly: true })).rejects.toBeInstanceOf(ConfigError);
    await expect(Store.open(MEMORY_STORE, { readOnly: true })).rejects.toBeInstanceOf(ConfigError);
  });
});
