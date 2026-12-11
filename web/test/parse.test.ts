import { describe, expect, it } from 'vitest';
import { ExportError, parseLicence, parseManifest, parseSeriesFile, parseSeriesMeta } from '../src/data/parse.js';
import { CC_BY, exportFiles, seriesFile } from './helpers.js';

const PRICE = { metric: 'price.dayAhead', area: 'DE-LU', unit: 'EUR/MWh', start: '2025-10-24T22:00:00Z', values: [80, 90, null, 70] };

describe('parseManifest', () => {
  it('reads a version 1 JSON export and converts times to UTC milliseconds', () => {
    const m = parseManifest(exportFiles([PRICE])['manifest.json']);
    expect(m.version).toBe(1);
    expect(m.public).toBe(true);
    expect(m.generatedAt).toBe(Date.parse('2025-10-30T12:00:00Z'));
    expect(m.series).toHaveLength(1);
    const s = m.series[0]!;
    expect(s).toMatchObject({ source: 'energy-charts', metric: 'price.dayAhead', area: 'DE-LU', resolution: 'PT60M', unit: 'EUR/MWh', count: 4, nulls: 1, file: 'series/0.json' });
    expect(s.first).toBe(Date.parse('2025-10-24T22:00:00Z'));
    expect(s.last).toBe(Date.parse('2025-10-25T01:00:00Z'));
    expect(s.licence).toEqual(CC_BY);
  });

  it('ignores fields it does not know, at every level', () => {
    const files = exportFiles([{ ...PRICE, extra: { quality: 'A04', nested: { x: 1 } } }], { futureField: [1, 2, 3], licences: [{ ...CC_BY, sources: ['energy-charts'], logo: 'x.png' }] });
    const m = parseManifest(files['manifest.json']);
    expect(m.series).toHaveLength(1);
    expect(Object.keys(m.series[0]!)).not.toContain('quality');
    expect(m.licences).toEqual([{ ...CC_BY, sources: ['energy-charts'] }]);
    expect(m).not.toHaveProperty('futureField');
  });

  it('drops and counts series entries without required fields', () => {
    const files = exportFiles([PRICE]);
    const manifest = files['manifest.json'] as { series: unknown[] };
    manifest.series.push({ key: 'x' }, 'not an object', { ...(manifest.series[0] as object), first: 'yesterday' });
    const m = parseManifest(manifest);
    expect(m.series).toHaveLength(1);
    expect(m.invalid).toBe(3);
  });

  it('treats a missing series array as an empty export', () => {
    const m = parseManifest({ format: 'gridlens-export', version: 1, dataFormat: 'json' });
    expect(m.series).toEqual([]);
    expect(m.generatedAt).toBeNull();
    expect(m.public).toBe(false);
  });

  it('rejects anything that is not a gridlens export', () => {
    for (const value of [null, [], 'manifest', { format: 'other', version: 1 }]) {
      expect(() => parseManifest(value)).toThrowError(expect.objectContaining({ kind: 'format' }) as Error);
    }
  });

  it('rejects an unsupported format version with kind "version"', () => {
    for (const version of [2, 0, '1', undefined]) {
      let caught: unknown;
      try {
        parseManifest({ format: 'gridlens-export', version, dataFormat: 'json', series: [] });
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(ExportError);
      expect((caught as ExportError).kind).toBe('version');
    }
  });

  it('rejects a Parquet or CSV export', () => {
    expect(() => parseManifest({ format: 'gridlens-export', version: 1, dataFormat: 'parquet', series: [] })).toThrowError(/JSON export/);
  });
});

describe('parseLicence', () => {
  it('counts only a literal true as redistributable', () => {
    expect(parseLicence({ ...CC_BY, redistributable: 'true' }).redistributable).toBe(false);
    expect(parseLicence({ ...CC_BY, redistributable: 1 }).redistributable).toBe(false);
    expect(parseLicence({ id: 'X', attribution: 'Y' }).redistributable).toBe(false);
  });

  it('turns a missing or broken licence into a restricted one', () => {
    for (const value of [undefined, null, {}, { id: 'CC0' }, 'CC0']) {
      expect(parseLicence(value)).toMatchObject({ id: 'RESTRICTED', redistributable: false });
    }
  });

  it('keeps only http(s) licence links', () => {
    expect(parseLicence({ ...CC_BY, url: 'javascript:alert(1)' }).url).toBeUndefined();
    expect(parseLicence(CC_BY).url).toBe(CC_BY.url);
  });
});

describe('parseSeriesFile', () => {
  const body = seriesFile(PRICE);
  const meta = parseSeriesMeta(body)!;

  it('reads points into parallel UTC arrays and keeps nulls', () => {
    const s = parseSeriesFile(body, meta);
    expect(s.times).toEqual([0, 1, 2, 3].map((i) => Date.parse('2025-10-24T22:00:00Z') + i * 3_600_000));
    expect(s.values).toEqual([80, 90, null, 70]);
    expect(s.invalid).toBe(0);
  });

  it('drops unreadable points, sorts, and keeps the first of duplicate times', () => {
    const points = [
      ['2025-10-24T23:00:00Z', 2],
      ['2025-10-24T22:00:00Z', 1],
      ['2025-10-24T23:00:00Z', 99],
      ['not a time', 3],
      ['2025-10-25T00:00:00Z', 'NaN'],
      ['2025-10-25T01:00:00Z'],
      ['2025-10-25T02:00:00Z', 4, 'extra'],
    ];
    const s = parseSeriesFile({ ...body, points }, meta);
    expect(s.values).toEqual([1, 2, 4]);
    expect(s.invalid).toBe(4);
  });

  it('refuses a file that holds another series or has no points', () => {
    expect(() => parseSeriesFile({ ...body, key: 'other' }, meta)).toThrowError(/different series/);
    const { points: _p, ...noPoints } = body;
    expect(() => parseSeriesFile(noPoints, meta)).toThrowError(/no points/);
    expect(() => parseSeriesFile('[]', meta)).toThrowError(ExportError);
  });

  it('refuses a file that disagrees with its manifest entry, and returns the manifest entry otherwise', () => {
    expect(() => parseSeriesFile({ ...body, resolution: 'PT15M' }, meta)).toThrowError(/disagrees with the manifest on resolution/);
    expect(() => parseSeriesFile({ ...body, area: 'FR' }, meta)).toThrowError(/on area/);
    const s = parseSeriesFile({ ...body, licence: { ...CC_BY, attribution: 'Other text' } }, meta);
    expect(s.meta).toBe(meta);
    expect(s.fileLicence.attribution).toBe('Other text');
  });
});
