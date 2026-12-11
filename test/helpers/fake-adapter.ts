import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NoDataError } from '../../src/core/errors.js';
import type { Licence } from '../../src/core/licence.js';
import type { Resolution } from '../../src/core/resolution.js';
import type { Point, Series, SourceId } from '../../src/core/series.js';
import type {
  Capability,
  FetchContext,
  SeriesQuery,
  SourceAdapter,
  SourceDescriptor,
} from '../../src/sources/types.js';

export const HOUR = 3_600_000;
export const QUARTER = 900_000;

/** The day-ahead market switched to 15-minute products for delivery from 2025-10-01 (CET), 2025-09-30T22:00Z. */
export const MTU_SWITCH = Date.UTC(2025, 8, 30, 22);

export const OPEN_LICENCE: Licence = {
  id: 'CC-BY-4.0',
  attribution: 'Test data, CC BY 4.0',
  url: 'https://creativecommons.org/licenses/by/4.0/',
  redistributable: true,
};

export const CLOSED_LICENCE: Licence = { id: 'RESTRICTED', attribution: 'Test data, restricted', redistributable: false };

export interface FakeAdapterOptions {
  id?: SourceId;
  /** Licence per metric; default open. */
  licences?: Partial<Record<string, Licence>>;
  /** Added to every value; change it to simulate revised data. */
  offset?: number;
  /** The source has no data before this instant (NoDataError when the whole query is before it). */
  dataFrom?: number;
  /** Periods whose start is in one of these intervals come back as `null` values. */
  nullRanges?: { start: number; end: number }[];
  /** Throw this error for the given area. */
  failArea?: string;
}

/** A descriptor for a test adapter: no key, a generous rate limit, the open licence. */
export function fakeDescriptor(id: SourceId, overrides: Partial<SourceDescriptor> = {}): SourceDescriptor {
  return {
    id,
    name: `Fake ${id}`,
    homepage: 'https://example.org/',
    rateLimit: { requests: 1000, intervalMs: 1000 },
    licence: OPEN_LICENCE,
    ...overrides,
  };
}

/**
 * Deterministic adapter for tests. Prices change from PT60M to PT15M at `MTU_SWITCH`; every other metric is
 * hourly. `generation.actual` without psrType returns two production types. Records every query.
 */
export class FakeAdapter implements SourceAdapter {
  readonly id: SourceId;
  readonly descriptor: SourceDescriptor;
  readonly calls: SeriesQuery[] = [];
  options: FakeAdapterOptions;

  constructor(options: FakeAdapterOptions = {}) {
    this.id = options.id ?? 'entsoe';
    this.descriptor = fakeDescriptor(this.id);
    this.options = options;
  }

  capabilities(): Capability[] {
    return [{ metric: 'price.dayAhead', areas: ['CZ', 'DE-LU'], resolutions: ['PT60M', 'PT15M'] }];
  }

  async fetch(query: SeriesQuery, _ctx: FetchContext): Promise<Series[]> {
    this.calls.push({ ...query });
    if (this.options.failArea === query.area) throw new Error(`fake failure for ${query.area}`);
    const start = Math.max(query.start, this.options.dataFrom ?? -Infinity);
    if (start >= query.end) throw new NoDataError(`no data for ${query.area}`);
    const segments: { res: Resolution; step: number; start: number; end: number }[] = [];
    if (query.metric === 'price.dayAhead') {
      if (start < MTU_SWITCH) segments.push({ res: 'PT60M', step: HOUR, start, end: Math.min(query.end, MTU_SWITCH) });
      if (query.end > MTU_SWITCH) segments.push({ res: 'PT15M', step: QUARTER, start: Math.max(start, MTU_SWITCH), end: query.end });
    } else {
      segments.push({ res: 'PT60M', step: HOUR, start, end: query.end });
    }
    const psrTypes =
      query.metric === 'generation.actual' ? (query.psrType !== undefined ? [query.psrType] : ['B16', 'B19']) : [undefined];
    const out: Series[] = [];
    for (const seg of segments) {
      for (const psrType of psrTypes) {
        const points: Point[] = [];
        for (let t = Math.ceil(seg.start / seg.step) * seg.step; t < seg.end; t += seg.step) {
          const isNull = this.options.nullRanges?.some((r) => t >= r.start && t < r.end) ?? false;
          points.push({ t, v: isNull ? null : value(t, this.options.offset ?? 0) });
        }
        if (points.length === 0) continue;
        out.push({
          source: this.id,
          metric: query.metric,
          area: query.area,
          ...(query.areaTo !== undefined ? { areaTo: query.areaTo } : {}),
          ...(psrType !== undefined ? { psrType } : {}),
          resolution: seg.res,
          unit: query.metric === 'price.dayAhead' ? 'EUR/MWh' : 'MW',
          licence: this.options.licences?.[query.metric] ?? OPEN_LICENCE,
          points,
        });
      }
    }
    if (out.length === 0) throw new NoDataError(`no data for ${query.area}`);
    return out;
  }
}

/** Value of the fake series at `t`: hour of day plus quarter, so tests can predict it. */
export function value(t: number, offset = 0): number {
  const d = new Date(t);
  return d.getUTCHours() * 10 + d.getUTCMinutes() / 15 + offset;
}

/** A temporary directory, removed by `cleanup`. */
export function tempDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'gridlens-test-'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
