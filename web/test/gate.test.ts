import { describe, expect, it } from 'vitest';
import { assertSeriesAllowed, attributions, gateSeries, isSeriesAllowed } from '../src/data/gate.js';
import { bundleSource, Dataset } from '../src/data/load.js';
import { ExportError, parseManifest, parseSeriesFile } from '../src/data/parse.js';
import { buildView } from '../src/data/view.js';
import { CC0, CC_BY, RESTRICTED, exportFiles, range, type SeriesSpec } from './helpers.js';

const START = '2025-10-24T22:00:00Z';
const open: SeriesSpec = { metric: 'price.dayAhead', area: 'DE-LU', unit: 'EUR/MWh', start: START, values: range(24, () => 80) };
const closed: SeriesSpec = { source: 'entsoe', metric: 'price.dayAhead', area: 'FR', unit: 'EUR/MWh', licence: RESTRICTED, start: START, values: range(24, () => 999) };
const closedLoad: SeriesSpec = { source: 'entsoe', metric: 'load.actual', area: 'DE-LU', licence: RESTRICTED, start: START, values: range(24, () => 50_000) };

describe('licence gate', () => {
  it('splits the manifest into visible and hidden series', () => {
    const m = parseManifest(exportFiles([open, closed, closedLoad])['manifest.json']);
    const { visible, hidden } = gateSeries(m.series);
    expect(visible.map((s) => s.area)).toEqual(['DE-LU']);
    expect(hidden.map((s) => s.source)).toEqual(['entsoe', 'entsoe']);
  });

  it('hides series even when the manifest claims to be public', () => {
    const m = parseManifest(exportFiles([closed], { public: true })['manifest.json']);
    expect(m.public).toBe(true);
    expect(gateSeries(m.series).visible).toEqual([]);
  });

  it('treats a series without a readable licence as restricted', () => {
    const files = exportFiles([open]);
    const entry = (files['manifest.json'] as { series: Record<string, unknown>[] }).series[0]!;
    delete entry['licence'];
    const m = parseManifest(files['manifest.json']);
    expect(isSeriesAllowed(m.series[0]!)).toBe(false);
  });

  it('refuses a series file whose own licence is not redistributable', () => {
    const files = exportFiles([open]);
    const m = parseManifest(files['manifest.json']);
    const body = { ...(files['series/0.json'] as object), licence: RESTRICTED };
    const parsed = parseSeriesFile(body, m.series[0]!);
    expect(() => assertSeriesAllowed(m.series[0]!, parsed)).toThrowError(expect.objectContaining({ kind: 'licence' }) as Error);
  });

  it('never loads a hidden series, even when asked directly', async () => {
    const ds = await Dataset.open(bundleSource({ files: exportFiles([open, closed]) }));
    expect(ds.visible).toHaveLength(1);
    expect(ds.hidden).toHaveLength(1);
    await expect(ds.series(ds.hidden[0]!)).rejects.toMatchObject({ kind: 'licence' });
  });

  it('refuses a visible manifest entry whose file carries a restricted licence', async () => {
    const files = exportFiles([open]);
    files['series/0.json'] = { ...(files['series/0.json'] as object), licence: RESTRICTED };
    const ds = await Dataset.open(bundleSource({ files }));
    await expect(ds.series(ds.visible[0]!)).rejects.toBeInstanceOf(ExportError);
    const view = await buildView(ds, 'DE-LU', { from: '2025-10-25', to: '2025-10-25' });
    expect(view.price).toBeUndefined();
    expect(view.failed.map((f) => (f.error as ExportError).kind)).toEqual(['licence']);
    expect(view.shown).toEqual([]);
  });

  it('keeps restricted values out of every view, its prices and its footer', async () => {
    const ds = await Dataset.open(bundleSource({ files: exportFiles([open, closed, closedLoad]) }));
    const view = await buildView(ds, 'DE-LU', { from: '2025-10-25', to: '2025-10-25' });
    expect(view.zonePrices.has('FR')).toBe(false);
    expect(view.load).toBeUndefined();
    expect(view.shown.every((s) => s.licence.redistributable)).toBe(true);
    expect(view.coverage.every((r) => r.meta.licence.redistributable)).toBe(true);
    expect(attributions(view.shown).map((a) => a.licence.id)).toEqual(['CC-BY-4.0']);
  });
});

describe('attributions', () => {
  it('lists each licence once with its sources, and skips restricted ones', () => {
    const m = parseManifest(
      exportFiles([
        open,
        { ...open, metric: 'load.actual', unit: 'MW' },
        { ...open, source: 'energinet', area: 'DK1', licence: CC0 },
        { ...open, source: 'fingrid', area: 'FI', licence: { ...CC_BY, attribution: 'Fingrid' } },
        closed,
      ])['manifest.json'],
    );
    const a = attributions(m.series);
    expect(a.map((x) => [x.licence.attribution, x.sources])).toEqual([
      ['Energinet', ['energinet']],
      ['Energy-Charts / Fraunhofer ISE', ['energy-charts']],
      ['Fingrid', ['fingrid']],
    ]);
  });
});
