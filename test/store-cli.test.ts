import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EXIT_OK, EXIT_RUNTIME, EXIT_USAGE, run, type CliDeps } from '../src/cli/main.js';
import { HttpClient } from '../src/http/client.js';
import type { Manifest } from '../src/store/export-format.js';
import { AdapterRegistry } from '../src/sources/registry.js';
import type { Series } from '../src/core/series.js';
import type { FetchContext, SeriesQuery } from '../src/sources/types.js';
import { CLOSED_LICENCE, FakeAdapter, fakeDescriptor, tempDir } from './helpers/fake-adapter.js';

const NOW = Date.UTC(2025, 0, 3, 9);

async function cli(argv: string[], deps: CliDeps = {}) {
  let out = '';
  let err = '';
  const code = await run(argv, { stdout: (t) => (out += t), stderr: (t) => (err += t) }, deps);
  return { code, out, err };
}

describe('cli: store commands end to end', () => {
  let tmp: ReturnType<typeof tempDir>;
  let adapter: FakeAdapter;
  let deps: CliDeps;
  beforeEach(() => {
    tmp = tempDir();
    adapter = new FakeAdapter({ licences: { 'load.actual': CLOSED_LICENCE } });
    deps = {
      registry: new AdapterRegistry().register(adapter),
      dbPath: join(tmp.dir, 'nested', 'gridlens.duckdb'),
      http: new HttpClient(),
      env: {},
      now: () => NOW,
    };
  });
  afterEach(() => tmp.cleanup());

  const fetchPrices = ['fetch', '--source', 'entsoe', '--metric', 'price.dayAhead', '--area', 'CZ,DE-LU', '--from', '2025-01-01'];

  it('fetches into a new store, queries it with sql and downloads nothing on the second run', async () => {
    const first = await cli(fetchPrices, deps);
    expect(first.err).toBe('');
    expect(first.code).toBe(EXIT_OK);
    // `to` defaults to the start of tomorrow (UTC): 2025-01-01..2025-01-04 is 72 hours.
    expect(first.out).toBe(
      'entsoe price.dayAhead CZ 2025-01-01T00:00:00.000Z..2025-01-04T00:00:00.000Z: 1 request(s), 72 new, 0 updated point(s)\n' +
        'entsoe price.dayAhead DE-LU 2025-01-01T00:00:00.000Z..2025-01-04T00:00:00.000Z: 1 request(s), 72 new, 0 updated point(s)\n',
    );
    expect(adapter.calls).toHaveLength(2);

    const sql = await cli(
      ['sql', '--format', 'json', 'SELECT area, count(*) AS n, min(ts) AS first FROM points GROUP BY area ORDER BY area'],
      deps,
    );
    expect(sql.code).toBe(EXIT_OK);
    expect(JSON.parse(sql.out)).toEqual([
      { area: 'CZ', n: 72, first: '2025-01-01T00:00:00.000Z' },
      { area: 'DE-LU', n: 72, first: '2025-01-01T00:00:00.000Z' },
    ]);

    const again = await cli([...fetchPrices, '--json'], deps);
    expect(again.code).toBe(EXIT_OK);
    expect(JSON.parse(again.out)).toMatchObject({
      db: deps.dbPath,
      jobs: [
        { requests: 0, inserted: 0, updated: 0 },
        { requests: 0, inserted: 0, updated: 0 },
      ],
    });
    expect(adapter.calls).toHaveLength(2);
    expect((await cli(fetchPrices, deps)).out).toMatch(/CZ .*: up to date\n.*DE-LU .*: up to date\n/);
  });

  it('refetches with --refetch and reads dates in --tz', async () => {
    const args = [...fetchPrices.slice(0, 5), '--area', 'CZ', '--from', '2025-01-02', '--to', '2025-01-03', '--tz', 'Europe/Prague'];
    expect((await cli(args, deps)).out).toContain('CZ 2025-01-01T23:00:00.000Z..2025-01-02T23:00:00.000Z: 1 request(s), 24 new');
    adapter.options.offset = 5;
    expect((await cli([...args, '--refetch'], deps)).out).toContain('1 request(s), 0 new, 24 updated point(s)');
  });

  it('runs a config file and reports a failing job without stopping the others', async () => {
    adapter.options.failArea = 'DE-LU';
    const config = join(tmp.dir, 'fetch.json');
    writeFileSync(
      config,
      JSON.stringify({
        from: '2025-01-01',
        to: '2025-01-02',
        fetch: [
          { source: 'entsoe', metric: 'price.dayAhead', areas: ['DE-LU', 'CZ'] },
          { source: 'entsoe', metric: 'load.actual', area: 'CZ' },
        ],
      }),
    );
    const r = await cli(['fetch', '--config', config], deps);
    expect(r.code).toBe(EXIT_RUNTIME);
    expect(r.err).toBe('gridlens: entsoe price.dayAhead DE-LU 2025-01-01T00:00:00.000Z..2025-01-02T00:00:00.000Z: fake failure for DE-LU\n');
    expect(r.out.trimEnd().split('\n')).toHaveLength(2);

    const status = await cli(['status'], deps);
    expect(status.code).toBe(EXIT_OK);
    const lines = status.out.trimEnd().split('\n');
    expect(lines[0]).toMatch(/^SOURCE\s+METRIC\s+AREA\s+PSR\s+RES\s+FIRST\s+LAST\s+POINTS\s+NULLS\s+LICENCE$/);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/^entsoe\s+load\.actual\s+CZ\s+-\s+PT60M\s+2025-01-01T00:00:00\.000Z\s+2025-01-01T23:00:00\.000Z\s+24\s+0\s+RESTRICTED \(restricted\)$/);
    expect(lines[2]).toMatch(/price\.dayAhead\s+CZ .* CC-BY-4\.0$/);

    const json = JSON.parse((await cli(['status', '--json'], deps)).out) as { metric: string; first: string }[];
    expect(json.map((s) => s.metric)).toEqual(['load.actual', 'price.dayAhead']);
    expect(json[0]).toMatchObject({ first: '2025-01-01T00:00:00.000Z', lastFetchedAt: '2025-01-03T09:00:00.000Z' });
  });

  it('reports a broken config file as a runtime error', async () => {
    const config = join(tmp.dir, 'bad.json');
    writeFileSync(config, '{"fetch": []}');
    const r = await cli(['fetch', '--config', config], deps);
    expect(r.code).toBe(EXIT_RUNTIME);
    expect(r.err).toContain("non-empty 'fetch'");
    expect((await cli(['fetch', '--config', join(tmp.dir, 'missing.json')], deps)).err).toContain('Cannot read the config');
  });

  it('exports publicly without the restricted series', async () => {
    await cli([...fetchPrices.slice(0, 5), '--area', 'CZ', '--from', '2025-01-01', '--to', '2025-01-02'], deps);
    await cli(['fetch', '--source', 'entsoe', '--metric', 'load.actual', '--area', 'CZ', '--from', '2025-01-01', '--to', '2025-01-02'], deps);
    const out = join(tmp.dir, 'public');
    const r = await cli(['export', '--format', 'json', '--out', out, '--public'], deps);
    expect(r.code).toBe(EXIT_OK);
    expect(r.err).toBe('gridlens: left out entsoe|load.actual|CZ|||PT60M (licence RESTRICTED is not redistributable)\n');
    expect(r.out).toContain('Exported 1 series');
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8')) as Manifest;
    expect(manifest.series.map((s) => s.metric)).toEqual(['price.dayAhead']);

    const all = await cli(['export', '--format', 'csv', '--out', join(tmp.dir, 'all'), '--json'], deps);
    expect(JSON.parse(all.out)).toMatchObject({ files: ['manifest.json', 'points.csv'], series: 2, excluded: [] });
  });

  it('refuses a public export when nothing is redistributable', async () => {
    await cli(['fetch', '--source', 'entsoe', '--metric', 'load.actual', '--area', 'CZ', '--from', '2025-01-01', '--to', '2025-01-02'], deps);
    const r = await cli(['export', '--format', 'parquet', '--out', join(tmp.dir, 'x'), '--public'], deps);
    expect(r.code).toBe(EXIT_RUNTIME);
    expect(r.err).toContain('Nothing to export publicly');
    expect(existsSync(join(tmp.dir, 'x'))).toBe(false);
  });

  it('handles a store that does not exist yet', async () => {
    expect(await cli(['status'], deps)).toEqual({ code: EXIT_OK, out: `Store is empty (${deps.dbPath}).\n`, err: '' });
    expect((await cli(['status', '--json'], deps)).out).toBe('[]\n');
    const sql = await cli(['sql', 'SELECT 1'], deps);
    expect(sql.code).toBe(EXIT_RUNTIME);
    expect(sql.err).toContain("Run 'gridlens fetch' first");
    expect((await cli(['export', '--format', 'json', '--out', join(tmp.dir, 'o')], deps)).code).toBe(EXIT_RUNTIME);
    expect(existsSync(deps.dbPath!)).toBe(false);
  });

  it('renders sql results as a table, CSV and JSON', async () => {
    await cli([...fetchPrices.slice(0, 5), '--area', 'CZ', '--from', '2025-01-01', '--to', '2025-01-02'], deps);
    const q = `SELECT 'a,"b"' AS s, NULL AS n, 1.5 AS x`;
    expect((await cli(['sql', q], deps)).out).toBe('s      n     x\na,"b"  NULL  1.5\n');
    expect((await cli(['sql', '--format', 'csv', q], deps)).out).toBe('s,n,x\n"a,""b""",,1.5\n');
    expect(JSON.parse((await cli(['sql', '--format', 'json', q], deps)).out)).toEqual([{ s: 'a,"b"', n: null, x: 1.5 }]);
  });

  it('opens sql read-only and reports SQL errors as runtime errors', async () => {
    await cli([...fetchPrices.slice(0, 5), '--area', 'CZ', '--from', '2025-01-01', '--to', '2025-01-02'], deps);
    const del = await cli(['sql', 'DELETE FROM points'], deps);
    expect(del.code).toBe(EXIT_RUNTIME);
    const bad = await cli(['sql', 'SELEC 1'], deps);
    expect(bad.code).toBe(EXIT_RUNTIME);
    expect(bad.err).toMatch(/syntax error/i);
    expect(JSON.parse((await cli(['sql', '--format', 'json', 'SELECT count(*) AS n FROM points'], deps)).out)).toEqual([{ n: 24 }]);
  });

  it('keeps sql away from other files and to one statement', async () => {
    await cli([...fetchPrices.slice(0, 5), '--area', 'CZ', '--from', '2025-01-01', '--to', '2025-01-02'], deps);
    const leak = join(tmp.dir, 'leak.csv');
    const copy = await cli(['sql', `COPY (SELECT * FROM points) TO '${leak.replace(/'/g, "''")}'`], deps);
    expect(copy.code).toBe(EXIT_RUNTIME);
    expect(existsSync(leak)).toBe(false);
    const read = await cli(['sql', `SELECT * FROM read_csv('${join(tmp.dir, 'x.csv').replace(/'/g, "''")}')`], deps);
    expect(read.code).toBe(EXIT_RUNTIME);
    const two = await cli(['sql', 'SELECT 1; SELECT 2'], deps);
    expect(two.code).toBe(EXIT_RUNTIME);
    expect(two.err).toMatch(/exactly one SQL statement/);
  });

  it('picks the store from --db, then GRIDLENS_DB', async () => {
    const viaEnv = join(tmp.dir, 'env.duckdb');
    const { dbPath: _d, ...rest } = deps;
    const envDeps = { ...rest, env: { GRIDLENS_DB: viaEnv } };
    await cli([...fetchPrices.slice(0, 5), '--area', 'CZ', '--from', '2025-01-01', '--to', '2025-01-02'], envDeps);
    expect(existsSync(viaEnv)).toBe(true);
    const viaFlag = join(tmp.dir, 'flag.duckdb');
    await cli([...fetchPrices.slice(0, 5), '--area', 'CZ', '--from', '2025-01-01', '--to', '2025-01-02', '--db', viaFlag], envDeps);
    expect(existsSync(viaFlag)).toBe(true);
  });

  it.each([
    [['fetch', '--source', 'entsoe']],
    [['fetch', ...fetchPrices.slice(1), '--from', 'soon']],
    [['fetch', ...fetchPrices.slice(1), '--metric', 'nope']],
    [['fetch', '--config', 'x.json', '--area', 'CZ']],
    [['fetch', '--bogus']],
    [['sql']],
    [['sql', 'SELECT 1', 'SELECT 2']],
    [['sql', '--format', 'xml', 'SELECT 1']],
    [['export', '--out', 'x']],
    [['export', '--format', 'json']],
    [['status', 'extra']],
  ])('exits with a usage error for %j', async (argv) => {
    const r = await cli(argv, deps);
    expect(r.code).toBe(EXIT_USAGE);
    expect(r.err).toMatch(/^gridlens: .*\nRun 'gridlens --help' for usage\.\n$/s);
    expect(existsSync(deps.dbPath!)).toBe(false);
  });

  it('rejects a source the registry does not know as a usage error', async () => {
    const r = await cli(fetchPrices, { ...deps, registry: new AdapterRegistry() });
    expect(r.code).toBe(EXIT_USAGE);
    expect(r.err).toContain("unknown source 'entsoe'");
    expect(existsSync(deps.dbPath!)).toBe(false);
  });

  it('lists the store commands in the help', async () => {
    const help = (await cli(['--help'])).out;
    for (const c of ['fetch', 'status', 'sql', 'export']) expect(help).toMatch(new RegExp(`^  ${c}\\s`, 'm'));
    expect((await cli(['fetch', '--help'])).out).toContain('--config');
  });
});

/** Makes two HTTP requests per fetch before answering like `FakeAdapter`. */
class ChattyAdapter extends FakeAdapter {
  override readonly descriptor = fakeDescriptor('entsoe', { rateLimit: { requests: 1, intervalMs: 60_000 } });

  override async fetch(query: SeriesQuery, ctx: FetchContext): Promise<Series[]> {
    for (let i = 0; i < 2; i++) await ctx.http.request({ source: this.id, url: `https://example.org/${i}` });
    return super.fetch(query, ctx);
  }
}

describe('cli: default HTTP wiring', () => {
  let tmp: ReturnType<typeof tempDir>;
  beforeEach(() => {
    tmp = tempDir();
  });
  afterEach(() => tmp.cleanup());

  it('throttles each source to the rate limit of its descriptor when no client is injected', async () => {
    let clock = NOW;
    const sleeps: number[] = [];
    const urls: string[] = [];
    const deps: CliDeps = {
      registry: new AdapterRegistry().register(new ChattyAdapter()),
      dbPath: join(tmp.dir, 'gridlens.duckdb'),
      env: {},
      now: () => NOW,
      httpOptions: {
        fetch: async (url) => {
          urls.push(url);
          return new Response('ok');
        },
        now: () => clock,
        sleep: async (ms) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    };
    const r = await cli(
      ['fetch', '--source', 'entsoe', '--metric', 'price.dayAhead', '--area', 'CZ', '--from', '2025-01-01'],
      deps,
    );
    expect(r.err).toBe('');
    expect(r.code).toBe(EXIT_OK);
    expect(urls).toEqual(['https://example.org/0', 'https://example.org/1']);
    // One request per minute: the second request waits for the bucket to refill.
    expect(sleeps).toEqual([60_000]);
  });
});
