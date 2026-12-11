import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { gateSeries } from '../src/data/gate.js';
import { bundleSource, Dataset, fileSource, isSafeRelativePath, urlSource } from '../src/data/load.js';
import { ExportError } from '../src/data/parse.js';
import { availableDays, buildView, defaultPeriod, defaultZone, zonesWithData } from '../src/data/view.js';
import { exportFiles, openExport, range, RESTRICTED, type SeriesSpec } from './helpers.js';

const DAY_START = '2025-10-25T22:00:00Z'; // 26 Oct 2025 00:00 CEST, the 25-hour delivery day

const specs: SeriesSpec[] = [
  { metric: 'price.dayAhead', area: 'DE-LU', unit: 'EUR/MWh', resolution: 'PT15M', start: DAY_START, values: range(100, (i) => 50 + (i % 4)) },
  { metric: 'price.dayAhead', area: 'FR', unit: 'EUR/MWh', start: DAY_START, values: range(25, () => 40) },
  { metric: 'load.actual', area: 'DE-LU', resolution: 'PT15M', start: DAY_START, values: range(100, () => 50_000) },
  { metric: 'generation.actual', area: 'DE-LU', psrType: 'B16', resolution: 'PT15M', start: DAY_START, values: range(100, () => 1000) },
  { metric: 'generation.actual', area: 'DE-LU', psrType: 'B05', start: DAY_START, values: range(25, () => 3000) },
  { metric: 'flow.physical', area: 'DE-LU', areaTo: 'FR', start: DAY_START, values: range(25, () => 500) },
  { metric: 'flow.physical', area: 'PL', areaTo: 'DE-LU', start: DAY_START, values: range(25, () => 200) },
  { metric: 'frequency', area: 'CE', unit: 'Hz', resolution: 'PT1S', start: '2025-10-26T10:00:00Z', values: range(600, (i) => 50 + ((i % 5) - 2) * 0.01) },
  { source: 'entsoe', metric: 'load.actual', area: 'DE-LU', licence: RESTRICTED, start: DAY_START, values: range(25, () => 1) },
];

describe('buildView', () => {
  it('prepares every panel of a zone over the 25-hour delivery day', async () => {
    const ds = await openExport(specs);
    expect(zonesWithData(ds.visible)).toEqual(['DE-LU', 'FR', 'PL']);
    expect(defaultZone(ds.visible)).toBe('DE-LU');
    expect(availableDays(ds.visible)).toEqual(['2025-10-26']);
    expect(defaultPeriod(ds.visible)).toEqual({ from: '2025-10-26', to: '2025-10-26' });

    const view = await buildView(ds, 'DE-LU', { from: '2025-10-26', to: '2025-10-26' });
    expect(view.days).toEqual(['2025-10-26']);
    expect(view.range.end - view.range.start).toBe(25 * 3_600_000);
    expect(view.failed).toEqual([]);

    expect(view.price).toMatchObject({ unit: 'EUR/MWh', mean: 51.5, resolutions: ['PT15M'] });
    expect(view.price!.periods).toHaveLength(100);
    expect(view.price!.heat.doubled).toEqual(['2025-10-26']);
    expect(view.zonePrices.get('FR')).toBe(40);

    expect(view.load).toMatchObject({ source: 'energy-charts', mean: 50_000, forecast: [] });
    expect(view.generation!.stack.layers.map((l) => l.psrType)).toEqual(['B05', 'B16']);
    // 25 hours: 3000 MW of coal and 1000 MW of solar.
    expect(view.generation!.totalMWh).toBe(100_000);
    expect(view.generation!.renewableMWh).toBe(25_000);

    expect(view.flows!.lines.map((l) => [l.neighbour, l.meanMw])).toEqual([
      ['FR', 500],
      ['PL', -200],
    ]);
    expect(view.flows!.net.every((p) => p.v === 300)).toBe(true);
    expect(view.flows!.exportMWh).toBe(12_500);

    expect(view.frequency).toMatchObject({ area: 'CE' });
    expect(view.frequency!.histogram.total).toBe(600);

    expect(view.coverage.every((r) => r.coverage > 0)).toBe(true);
    expect(view.coverage.some((r) => r.meta.source === 'entsoe')).toBe(false);
    expect(view.coverage.some((r) => r.meta.metric === 'frequency')).toBe(true);
    expect(view.shown.length).toBeGreaterThan(0);
    expect(view.shown.every((m) => m.licence.redistributable)).toBe(true);
  });

  it('shows prices for a zone that has nothing else', async () => {
    const view = await buildView(await openExport(specs), 'FR', { from: '2025-10-26', to: '2025-10-26' });
    expect(view.price?.mean).toBe(40);
    expect(view.load).toBeUndefined();
    expect(view.generation).toBeUndefined();
    expect(view.flows!.lines.map((l) => [l.neighbour, l.meanMw])).toEqual([['DE-LU', -500]]);
  });

  it('is empty, without failing, for a period with no data', async () => {
    const view = await buildView(await openExport(specs), 'DE-LU', { from: '2025-01-01', to: '2025-01-02' });
    expect(view.price).toBeUndefined();
    expect(view.flows).toBeUndefined();
    expect(view.coverage).toEqual([]);
    expect(view.shown).toEqual([]);
  });
});

describe('alternative flows', () => {
  it('opens an empty export', async () => {
    const ds = await Dataset.open(bundleSource({ files: exportFiles([]) }));
    expect(ds.visible).toEqual([]);
    expect(defaultPeriod(ds.visible)).toBeUndefined();
    expect(defaultZone(ds.visible)).toBeUndefined();
    const view = await buildView(ds, 'DE-LU', { from: '2025-10-26', to: '2025-10-26' });
    expect(view.coverage).toEqual([]);
  });

  it('reports a series whose file is missing and shows the rest', async () => {
    const files = exportFiles(specs);
    delete files['series/0.json'];
    const ds = await Dataset.open(bundleSource({ files }));
    const view = await buildView(ds, 'DE-LU', { from: '2025-10-26', to: '2025-10-26' });
    expect(view.failed).toHaveLength(1);
    expect(view.failed[0]!.meta.area).toBe('DE-LU');
    expect((view.failed[0]!.error as ExportError).kind).toBe('missing');
    expect(view.price).toBeUndefined();
    expect(view.load).toBeDefined();
  });

  it('refuses an unsupported format version before reading any series', async () => {
    const files = exportFiles(specs, { version: 2 });
    await expect(Dataset.open(bundleSource({ files }))).rejects.toMatchObject({ kind: 'version' });
  });

  it('refuses a folder without a manifest, and a manifest that is not an export', async () => {
    expect(() => fileSource([])).toThrowError(expect.objectContaining({ kind: 'missing' }) as Error);
    await expect(Dataset.open(bundleSource({ files: { 'manifest.json': { hello: 'world' } } }))).rejects.toMatchObject({ kind: 'format' });
  });

  it('reads a picked folder, wherever the manifest sits in it', async () => {
    const files = exportFiles(specs.slice(0, 2));
    const picked = Object.entries(files).map(([path, body]) => ({
      name: path.split('/').pop()!,
      webkitRelativePath: `my-export/${path}`,
      text: async () => JSON.stringify(body),
    }));
    const ds = await Dataset.open(fileSource(picked));
    expect(ds.visible).toHaveLength(2);
    expect((await ds.series(ds.visible[0]!)).values).toHaveLength(100);
  });

  it('never follows a manifest file path out of the export folder', async () => {
    expect(isSafeRelativePath('series/1.json')).toBe(true);
    for (const p of ['../secret.json', '/etc/passwd', 'https://evil.example/x.json', 'C:\\x.json', 'series/../../x.json', '']) {
      expect(isSafeRelativePath(p)).toBe(false);
    }
    const files = exportFiles(specs.slice(0, 1));
    (files['manifest.json'] as { series: { file: string }[] }).series[0]!.file = '../outside.json';
    const ds = await Dataset.open(bundleSource({ files }));
    await expect(ds.series(ds.visible[0]!)).rejects.toMatchObject({ kind: 'missing' });
  });

  it('reports a missing manifest over http as "missing"', async () => {
    const fetchStub: typeof fetch = async () => new Response('not found', { status: 404 });
    const original = globalThis.fetch;
    globalThis.fetch = fetchStub;
    try {
      await expect(Dataset.open(urlSource('https://example.test/data/'))).rejects.toMatchObject({ kind: 'missing' });
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('bundled sample', () => {
  const dir = fileURLToPath(new URL('../sample/export', import.meta.url));

  it.runIf(existsSync(join(dir, 'manifest.json')))('passes the licence gate and opens', async () => {
    const files: Record<string, unknown> = {};
    const walk = (d: string): void => {
      for (const name of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, name.name);
        if (name.isDirectory()) walk(p);
        else files[relative(dir, p).split(sep).join('/')] = JSON.parse(readFileSync(p, 'utf8'));
      }
    };
    walk(dir);
    const ds = await Dataset.open(bundleSource({ files }));
    expect(ds.manifest.public).toBe(true);
    expect(ds.hidden).toEqual([]);
    expect(gateSeries(ds.manifest.series).hidden).toEqual([]);
    const period = defaultPeriod(ds.visible)!;
    const view = await buildView(ds, defaultZone(ds.visible)!, period);
    expect(view.failed).toEqual([]);
    expect(view.price).toBeDefined();
    expect(view.shown.every((m) => m.licence.redistributable)).toBe(true);
  });
});
