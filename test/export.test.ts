import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError, LicenceError } from '../src/core/errors.js';
import { HttpClient } from '../src/http/client.js';
import { exportStore } from '../src/store/export.js';
import type { Manifest, SeriesFile } from '../src/store/export-format.js';
import { runFetchJob } from '../src/store/fetch.js';
import { MEMORY_STORE, Store } from '../src/store/store.js';
import { CLOSED_LICENCE, FakeAdapter, HOUR, MTU_SWITCH, OPEN_LICENCE, tempDir, value } from './helpers/fake-adapter.js';

const ctx = { http: new HttpClient(), env: {} };
const T0 = Date.UTC(2025, 0, 1);
const NOW = Date.UTC(2025, 0, 10, 12);

async function fill(store: Store): Promise<void> {
  const adapter = new FakeAdapter({
    licences: { 'load.actual': CLOSED_LICENCE },
    nullRanges: [{ start: T0 + 2 * HOUR, end: T0 + 3 * HOUR }],
  });
  const base = { source: 'entsoe', area: 'CZ', start: T0, end: T0 + 6 * HOUR } as const;
  await runFetchJob(store, adapter, { ...base, metric: 'price.dayAhead' }, { ctx });
  await runFetchJob(store, adapter, { ...base, metric: 'load.actual' }, { ctx });
  await runFetchJob(store, adapter, { ...base, metric: 'flow.physical', areaTo: 'DE-LU' }, { ctx });
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

describe('export', () => {
  let store: Store;
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(async () => {
    tmp = tempDir();
    store = await Store.open(MEMORY_STORE, { now: () => NOW });
  });
  afterEach(() => {
    store.close();
    tmp.cleanup();
  });

  it('writes a manifest and one JSON file per series', async () => {
    await fill(store);
    const out = join(tmp.dir, 'json');
    const r = await exportStore(store, { format: 'json', outDir: out, now: () => NOW });
    expect(r.excluded).toEqual([]);
    expect(r.files).toEqual([
      'manifest.json',
      'series/entsoe.flow_physical.CZ.to-DE-LU.PT60M.json',
      'series/entsoe.load_actual.CZ.PT60M.json',
      'series/entsoe.price_dayAhead.CZ.PT60M.json',
    ]);
    const manifest = readJson<Manifest>(join(out, 'manifest.json'));
    expect(manifest).toEqual(r.manifest);
    expect(manifest).toMatchObject({
      format: 'gridlens-export',
      version: 1,
      generatedAt: '2025-01-10T12:00:00.000Z',
      public: false,
      dataFormat: 'json',
    });
    expect(manifest.data).toBeUndefined();
    expect(manifest.licences).toEqual([
      { ...OPEN_LICENCE, sources: ['entsoe'] },
      { ...CLOSED_LICENCE, sources: ['entsoe'] },
    ]);
    const price = manifest.series.find((s) => s.metric === 'price.dayAhead')!;
    expect(price).toEqual({
      file: 'series/entsoe.price_dayAhead.CZ.PT60M.json',
      key: 'entsoe|price.dayAhead|CZ|||PT60M',
      source: 'entsoe',
      metric: 'price.dayAhead',
      area: 'CZ',
      resolution: 'PT60M',
      unit: 'EUR/MWh',
      licence: OPEN_LICENCE,
      first: '2025-01-01T00:00:00.000Z',
      last: '2025-01-01T05:00:00.000Z',
      count: 6,
      nulls: 1,
    });
    expect(manifest.series.find((s) => s.metric === 'flow.physical')).toMatchObject({ areaTo: 'DE-LU' });
    const file = readJson<SeriesFile>(join(out, price.file!));
    const { file: _f, ...entry } = price;
    expect(file).toEqual({
      ...entry,
      points: [0, 1, 2, 3, 4, 5].map((i) => [new Date(T0 + i * HOUR).toISOString(), i === 2 ? null : value(T0 + i * HOUR)]),
    });
  });

  it('public export leaves out series that are not redistributable, in every format', async () => {
    await fill(store);
    for (const format of ['json', 'csv', 'parquet'] as const) {
      const out = join(tmp.dir, `public-${format}`);
      const r = await exportStore(store, { format, outDir: out, public: true });
      expect(r.excluded).toEqual([{ key: 'entsoe|load.actual|CZ|||PT60M', licence: 'RESTRICTED' }]);
      expect(r.manifest.public).toBe(true);
      expect(r.manifest.series.map((s) => s.metric)).toEqual(['flow.physical', 'price.dayAhead']);
      expect(r.manifest.licences.map((l) => l.id)).toEqual(['CC-BY-4.0']);
      const all = r.files.map((f) => readFileSync(join(out, f))).join('');
      expect(all).not.toContain('load.actual');
      expect(all).not.toContain('RESTRICTED');
    }
    const rows = (await store.query(`SELECT DISTINCT metric FROM read_parquet('${join(tmp.dir, 'public-parquet', 'points.parquet')}') ORDER BY 1`)).rows;
    expect(rows).toEqual([{ metric: 'flow.physical' }, { metric: 'price.dayAhead' }]);
  });

  it('public export refuses a store with nothing redistributable', async () => {
    await runFetchJob(store, new FakeAdapter({ licences: { 'price.dayAhead': CLOSED_LICENCE } }), {
      source: 'entsoe',
      metric: 'price.dayAhead',
      area: 'CZ',
      start: T0,
      end: T0 + HOUR,
    }, { ctx });
    const out = join(tmp.dir, 'refused');
    await expect(exportStore(store, { format: 'json', outDir: out, public: true })).rejects.toBeInstanceOf(LicenceError);
    expect(existsSync(out)).toBe(false);
  });

  it('public export leaves out a series once any of its points is restricted', async () => {
    const job = { source: 'entsoe', metric: 'price.dayAhead', area: 'CZ', start: T0, end: T0 + 2 * HOUR } as const;
    await runFetchJob(store, new FakeAdapter(), job, { ctx });
    await runFetchJob(store, new FakeAdapter({ licences: { 'price.dayAhead': CLOSED_LICENCE } }), { ...job, metric: 'load.actual' }, { ctx });
    await runFetchJob(
      store,
      new FakeAdapter({ licences: { 'price.dayAhead': CLOSED_LICENCE } }),
      { ...job, start: T0 + 2 * HOUR, end: T0 + 3 * HOUR },
      { ctx },
    );
    const r = await exportStore(store, { format: 'json', outDir: tmp.dir, public: true });
    expect(r.excluded.map((e) => e.key)).toEqual(['entsoe|price.dayAhead|CZ|||PT60M']);
    expect(r.manifest.series.map((s) => s.metric)).toEqual(['load.actual']);
  });

  it('writes CSV with ISO timestamps, sorted by key and time', async () => {
    await fill(store);
    const r = await exportStore(store, { format: 'csv', outDir: tmp.dir });
    expect(r.files).toEqual(['manifest.json', 'points.csv']);
    expect(r.manifest).toMatchObject({ dataFormat: 'csv', data: 'points.csv' });
    expect(r.manifest.series.every((s) => s.file === undefined)).toBe(true);
    const lines = readFileSync(join(tmp.dir, 'points.csv'), 'utf8').trimEnd().split(/\r?\n/);
    expect(lines[0]).toBe(
      'source,metric,area,area_to,psr_type,resolution,unit,ts,value,licence,licence_attribution,licence_url,redistributable,fetched_at',
    );
    expect(lines).toHaveLength(1 + 18);
    expect(lines[1]).toBe(
      'entsoe,flow.physical,CZ,DE-LU,,PT60M,MW,2025-01-01T00:00:00.000Z,0.0,CC-BY-4.0,"Test data, CC BY 4.0",https://creativecommons.org/licenses/by/4.0/,true,2025-01-10T12:00:00.000Z',
    );
    expect(lines[3]).toContain(',2025-01-01T02:00:00.000Z,,');
  });

  it('writes Parquet with real timestamps', async () => {
    await fill(store);
    await exportStore(store, { format: 'parquet', outDir: tmp.dir });
    const path = join(tmp.dir, 'points.parquet').replaceAll("'", "''");
    const r = await store.query(
      `SELECT count(*) AS n, min(ts) AS first, typeof(min(ts)) AS t, count(*) - count(value) AS nulls FROM read_parquet('${path}')`,
    );
    expect(r.rows).toEqual([{ n: 18, first: '2025-01-01T00:00:00.000Z', t: 'TIMESTAMP WITH TIME ZONE', nulls: 3 }]);
  });

  it('exports an empty store as a manifest without series, also publicly', async () => {
    const r = await exportStore(store, { format: 'json', outDir: tmp.dir, public: true });
    expect(r.manifest.series).toEqual([]);
    expect(r.manifest.licences).toEqual([]);
    expect(r.files).toEqual(['manifest.json']);
    expect(readdirSync(join(tmp.dir, 'series'))).toEqual([]);
  });

  it('removes the outputs of an earlier export but keeps other files', async () => {
    await fill(store);
    await exportStore(store, { format: 'json', outDir: tmp.dir });
    writeFileSync(join(tmp.dir, 'series', 'old.json'), '{}');
    writeFileSync(join(tmp.dir, 'points.csv'), 'stale');
    writeFileSync(join(tmp.dir, 'README.txt'), 'keep me');
    await exportStore(store, { format: 'parquet', outDir: tmp.dir });
    expect(readdirSync(tmp.dir).sort()).toEqual(['README.txt', 'manifest.json', 'points.parquet']);
  });

  it('refuses a directory with a series/ folder that no earlier export wrote, and deletes nothing', async () => {
    mkdirSync(join(tmp.dir, 'series'), { recursive: true });
    writeFileSync(join(tmp.dir, 'series', 'mine.txt'), 'keep me');
    await fill(store);
    await expect(exportStore(store, { format: 'csv', outDir: tmp.dir })).rejects.toBeInstanceOf(ConfigError);
    expect(readdirSync(join(tmp.dir, 'series'))).toEqual(['mine.txt']);
    expect(existsSync(join(tmp.dir, 'points.csv'))).toBe(false);
  });

  it('gives series with the same file name different files', async () => {
    const adapter = new FakeAdapter();
    const job = { source: 'entsoe', metric: 'price.dayAhead', area: 'CZ', start: MTU_SWITCH - HOUR, end: MTU_SWITCH + HOUR } as const;
    await runFetchJob(store, adapter, job, { ctx });
    await runFetchJob(store, adapter, { ...job, metric: 'generation.actual' }, { ctx });
    const r = await exportStore(store, { format: 'json', outDir: tmp.dir });
    expect(new Set(r.files).size).toBe(r.files.length);
    expect(r.files).toContain('series/entsoe.generation_actual.CZ.psr-B16.PT60M.json');
    expect(r.files).toContain('series/entsoe.price_dayAhead.CZ.PT15M.json');
  });
});
