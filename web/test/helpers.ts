/** Builds small JSON exports in memory, in the exact shape `gridlens export --format json` writes. */
import { bundleSource, Dataset } from '../src/data/load.js';

export const CC_BY = { id: 'CC-BY-4.0', attribution: 'Energy-Charts / Fraunhofer ISE', url: 'https://creativecommons.org/licenses/by/4.0/', redistributable: true };
export const CC0 = { id: 'CC0-1.0', attribution: 'Energinet', redistributable: true };
export const RESTRICTED = { id: 'ENTSOE-TP', attribution: 'ENTSO-E Transparency Platform', redistributable: false };

export interface SeriesSpec {
  source?: string;
  metric: string;
  area: string;
  areaTo?: string;
  psrType?: string;
  resolution?: string;
  unit?: string;
  licence?: Record<string, unknown>;
  /** First period start (ISO, UTC). */
  start: string;
  /** Values, one per period of `resolution` (minutes). */
  values: (number | null)[];
  extra?: Record<string, unknown>;
}

const MINUTES: Record<string, number> = { PT15M: 15, PT30M: 30, PT60M: 60, PT1M: 1, PT1S: 1 / 60 };

export function seriesKey(s: SeriesSpec): string {
  return [s.source ?? 'energy-charts', s.metric, s.area, s.areaTo ?? '', s.psrType ?? '', s.resolution ?? 'PT60M'].join('|');
}

export function seriesFile(s: SeriesSpec): Record<string, unknown> {
  const resolution = s.resolution ?? 'PT60M';
  const step = MINUTES[resolution]! * 60_000;
  const t0 = Date.parse(s.start);
  const points = s.values.map((v, i) => [new Date(t0 + i * step).toISOString(), v]);
  const meta: Record<string, unknown> = {
    key: seriesKey(s),
    source: s.source ?? 'energy-charts',
    metric: s.metric,
    area: s.area,
    resolution,
    unit: s.unit ?? 'MW',
    licence: s.licence ?? CC_BY,
    first: points[0]?.[0] ?? s.start,
    last: points[points.length - 1]?.[0] ?? s.start,
    count: points.length,
    nulls: s.values.filter((v) => v === null).length,
    ...s.extra,
  };
  if (s.areaTo !== undefined) meta['areaTo'] = s.areaTo;
  if (s.psrType !== undefined) meta['psrType'] = s.psrType;
  return { ...meta, points };
}

export function exportFiles(specs: SeriesSpec[], manifestExtra: Record<string, unknown> = {}): Record<string, unknown> {
  const files: Record<string, unknown> = {};
  const series = specs.map((s, i) => {
    const file = `series/${i}.json`;
    const body = seriesFile(s);
    files[file] = body;
    const { points: _points, ...meta } = body;
    return { file, ...meta };
  });
  files['manifest.json'] = {
    format: 'gridlens-export',
    version: 1,
    generatedAt: '2025-10-30T12:00:00.000Z',
    public: true,
    dataFormat: 'json',
    licences: [],
    series,
    ...manifestExtra,
  };
  return files;
}

export function openExport(specs: SeriesSpec[], manifestExtra: Record<string, unknown> = {}): Promise<Dataset> {
  return Dataset.open(bundleSource({ files: exportFiles(specs, manifestExtra) }));
}

export function range<T = number | null>(n: number, f: (i: number) => T): T[] {
  return Array.from({ length: n }, (_, i) => f(i));
}
