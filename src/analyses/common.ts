import { ConfigError, NoDataError } from '../core/errors.js';
import { isRedistributable, type Licence } from '../core/licence.js';
import type { MetricId } from '../core/metrics.js';
import type { Outage } from '../core/outage.js';
import { compareResolution, resolutionMs, type Resolution } from '../core/resolution.js';
import type { Series, SourceId } from '../core/series.js';
import { DELIVERY_TIME_ZONE, addResolution, localDate, toIso, type Interval } from '../core/time.js';
import type { CoverageRow, OutageFilter, OutageReader, StoreReader } from '../store/store.js';

export const HOUR_MS = 3_600_000;

/** Production types of wind and solar generation: B16 solar, B18 wind offshore, B19 wind onshore. */
export const WIND_SOLAR_PSR_TYPES = ['B16', 'B18', 'B19'] as const;

/**
 * First period of the 15-minute day-ahead market time unit in SDAC: delivery day 2025-10-01 (CET), which starts at
 * 2025-09-30T22:00Z. Source: docs/sources.md (SDAC 15-minute MTU).
 */
export const MTU_SWITCH = Date.UTC(2025, 8, 30, 22);

/** Read access an analysis needs: stored series, and stored outages for the analyses that use them. */
export type AnalysisReader = StoreReader & Partial<OutageReader>;

/** One input series of an analysis, as listed in its result. */
export interface AnalysisInput {
  source: SourceId;
  metric: MetricId;
  area: string;
  areaTo?: string;
  psrType?: string;
  resolution: Resolution;
  /** Points of the series that the analysis received (gaps included). */
  points: number;
  licence: string;
}

/** The common shape of every analysis result. `data` is specific to the analysis. */
export interface AnalysisResult<D = unknown> {
  analysis: string;
  params: Record<string, string | number | boolean | null>;
  /** The time range of the inputs: the requested range, or the span of the data when none was given. */
  range: { start: string; end: string } | null;
  inputs: AnalysisInput[];
  /** Licences of every input series and outage record, without duplicates. */
  licences: Licence[];
  /** Whether the result may be published (dashboard, public export): only when every input is redistributable. */
  redistributable: boolean;
  /** Assumptions and data problems met on the way (missing series, skipped periods). */
  notes: string[];
  data: D;
}

/** A value over a half-open period `[start, end)`, UTC epoch ms. */
export interface Period {
  start: number;
  end: number;
  v: number;
}

/** End of the period of `t` in a series of `resolution`. Calendar resolutions follow the CET delivery calendar. */
export function periodEnd(t: number, resolution: Resolution): number {
  const ms = resolutionMs(resolution);
  return ms !== undefined ? t + ms : addResolution(t, resolution, 1, DELIVERY_TIME_ZONE);
}

/**
 * Turns the series of one quantity (one metric, area and production type, possibly at several resolutions) into
 * periods sorted by start, without overlaps. Gaps (`null`) are dropped. Where series of different resolutions
 * overlap, the finer one wins: a coarser period keeps only the parts no finer period covers, with its value (all
 * analysed quantities are rates or levels: MW, prices, Hz, so a part of a period has the period's value).
 */
export function toPeriods(series: readonly Series[]): Period[] {
  const ordered = [...series].sort((a, b) => compareResolution(a.resolution, b.resolution));
  let accepted: Period[] = [];
  for (const s of ordered) {
    const mine: Period[] = [];
    for (const p of s.points) {
      if (p.v === null || !Number.isFinite(p.v)) continue;
      const period = { start: p.t, end: periodEnd(p.t, s.resolution), v: p.v };
      if (accepted.length === 0 || !overlapsAny(accepted, period.start, period.end)) mine.push(period);
      else mine.push(...uncoveredParts(accepted, period));
    }
    if (mine.length > 0) accepted = mergeSorted(accepted, mine);
  }
  return accepted;
}

function mergeSorted(a: Period[], b: Period[]): Period[] {
  if (a.length === 0) return b;
  return [...a, ...b].sort((x, y) => x.start - y.start);
}

/** Index of the first period whose end is after `t`. */
function firstEndingAfter(periods: readonly Period[], t: number): number {
  let lo = 0;
  let hi = periods.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((periods[mid] as Period).end <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** The parts of `period` that no period of the sorted, non-overlapping `periods` covers. */
function uncoveredParts(periods: readonly Period[], period: Period): Period[] {
  const out: Period[] = [];
  let cursor = period.start;
  for (let i = firstEndingAfter(periods, period.start); i < periods.length; i++) {
    const p = periods[i] as Period;
    if (p.start >= period.end) break;
    if (p.start > cursor) out.push({ start: cursor, end: p.start, v: period.v });
    cursor = Math.max(cursor, p.end);
  }
  if (cursor < period.end) out.push({ start: cursor, end: period.end, v: period.v });
  return out;
}

function overlapsAny(periods: readonly Period[], start: number, end: number): boolean {
  const p = periods[firstEndingAfter(periods, start)];
  return p !== undefined && p.start < end;
}

/**
 * Time-weighted mean of `periods` over `[start, end)`, or `undefined` unless the periods cover the whole interval.
 */
export function meanOver(periods: readonly Period[], start: number, end: number): number | undefined {
  let covered = 0;
  let sum = 0;
  for (let i = firstEndingAfter(periods, start); i < periods.length; i++) {
    const p = periods[i] as Period;
    if (p.start >= end) break;
    const overlap = Math.min(end, p.end) - Math.max(start, p.start);
    covered += overlap;
    sum += p.v * overlap;
  }
  return covered === end - start && covered > 0 ? sum / covered : undefined;
}

/** Time-weighted overlap of `periods` with `[start, end)`, in ms. */
export function coveredMs(periods: readonly Period[], start: number, end: number): number {
  let covered = 0;
  for (let i = firstEndingAfter(periods, start); i < periods.length; i++) {
    const p = periods[i] as Period;
    if (p.start >= end) break;
    covered += Math.min(end, p.end) - Math.max(start, p.start);
  }
  return covered;
}

/** Hourly means of the UTC hours that `periods` cover completely, sorted by hour. */
export function hourlyMeans(periods: readonly Period[]): Map<number, number> {
  const sums = new Map<number, { sum: number; covered: number }>();
  for (const p of periods) {
    for (let h = Math.floor(p.start / HOUR_MS) * HOUR_MS; h < p.end; h += HOUR_MS) {
      const overlap = Math.min(p.end, h + HOUR_MS) - Math.max(p.start, h);
      const acc = sums.get(h) ?? { sum: 0, covered: 0 };
      acc.sum += p.v * overlap;
      acc.covered += overlap;
      sums.set(h, acc);
    }
  }
  const out = new Map<number, number>();
  for (const [h, acc] of [...sums].sort((a, b) => a[0] - b[0])) {
    if (acc.covered === HOUR_MS) out.set(h, acc.sum / HOUR_MS);
  }
  return out;
}

/** The value of the last period that starts at or before `t` (a step function), or `undefined`. */
export function latestAtOrBefore(periods: readonly Period[], t: number): number | undefined {
  let lo = 0;
  let hi = periods.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((periods[mid] as Period).start <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo === 0 ? undefined : (periods[lo - 1] as Period).v;
}

/** Calendar month `YYYY-MM` of `t` in `timeZone` (default: the CET delivery calendar). */
export function monthOf(t: number, timeZone = DELIVERY_TIME_ZONE): string {
  return localDate(t, timeZone).slice(0, 7);
}

export function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

/** Population standard deviation. */
export function stdDev(values: readonly number[]): number | null {
  const m = mean(values);
  if (m === null) return null;
  let sum = 0;
  for (const v of values) sum += (v - m) ** 2;
  return Math.sqrt(sum / values.length);
}

/** Pearson correlation of paired values; `null` with fewer than two pairs or without variance on either side. */
export function correlation(xs: readonly number[], ys: readonly number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;
  const mx = mean(xs.slice(0, n)) as number;
  const my = mean(ys.slice(0, n)) as number;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = (xs[i] as number) - mx;
    const dy = (ys[i] as number) - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

/** Percentile `q` (0..1) of sorted values, nearest-rank. */
export function percentileSorted(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil(q * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1] as number;
}

/** Rounds for output: keeps results stable and readable. `null` stays `null`. */
export function round(value: number | null | undefined, digits = 3): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  const f = 10 ** digits;
  const r = Math.round(value * f) / f;
  return Object.is(r, -0) ? 0 : r;
}

export function licenceKey(l: Licence): string {
  return JSON.stringify([l.id, l.attribution, l.url ?? null, l.redistributable]);
}

/** Licences of the inputs, without duplicates, in first-seen order. */
export function collectLicences(series: readonly Series[], outages: readonly Outage[] = []): Licence[] {
  const seen = new Map<string, Licence>();
  for (const l of [...series.map((s) => s.licence), ...outages.map((o) => o.licence)]) {
    const key = licenceKey(l);
    if (!seen.has(key)) seen.set(key, l);
  }
  return [...seen.values()];
}

/** Builds the common result envelope from the inputs the analysis received. */
export function buildResult<D>(
  analysis: string,
  params: AnalysisResult['params'],
  series: readonly Series[],
  notes: string[],
  data: D,
  options: { range?: Interval; outages?: readonly Outage[] } = {},
): AnalysisResult<D> {
  const licences = collectLicences(series, options.outages ?? []);
  let range: AnalysisResult['range'] = null;
  if (options.range !== undefined) {
    range = { start: toIso(options.range.start), end: toIso(options.range.end) };
  } else {
    let first = Infinity;
    let last = -Infinity;
    for (const s of series) {
      const head = s.points[0];
      const tail = s.points[s.points.length - 1];
      if (head !== undefined) first = Math.min(first, head.t);
      if (tail !== undefined) last = Math.max(last, periodEnd(tail.t, s.resolution));
    }
    if (Number.isFinite(first)) range = { start: toIso(first), end: toIso(last) };
  }
  return {
    analysis,
    params,
    range,
    inputs: series.map((s) => ({
      source: s.source,
      metric: s.metric,
      area: s.area,
      ...(s.areaTo !== undefined ? { areaTo: s.areaTo } : {}),
      ...(s.psrType !== undefined ? { psrType: s.psrType } : {}),
      resolution: s.resolution,
      points: s.points.length,
      licence: s.licence.id,
    })),
    licences,
    redistributable: isRedistributable(licences),
    notes: [...new Set(notes)],
    data,
  };
}

/** What to load: one quantity, at every stored resolution. `psrType` undefined means a series without one. */
export interface SeriesSelection {
  metric: MetricId;
  area: string;
  areaTo?: string;
  psrType?: string;
}

/**
 * Loads series from a store for the analyses. Reads the coverage once. When several sources hold the same quantity,
 * it takes the requested source, else `entsoe`, else the first in alphabetical order, and says so in `notes`.
 */
export class SeriesLoader {
  readonly notes: string[] = [];
  /** Every source a `load` call took data from. */
  readonly sourcesUsed = new Set<string>();
  private coverageRows: Promise<CoverageRow[]> | undefined;

  constructor(
    private readonly reader: StoreReader,
    private readonly range: Interval | undefined,
    private readonly source: SourceId | undefined,
  ) {}

  /** Every stored series of the selection from one source, finest resolution first; `[]` when there is none. */
  async load(sel: SeriesSelection): Promise<Series[]> {
    this.coverageRows ??= this.reader.coverage();
    const rows = (await this.coverageRows).filter(
      (r) =>
        r.metric === sel.metric &&
        r.area === sel.area &&
        r.areaTo === sel.areaTo &&
        r.psrType === sel.psrType &&
        (this.source === undefined || r.source === this.source),
    );
    if (rows.length === 0) return [];
    const sources = [...new Set(rows.map((r) => r.source))].sort();
    const source = sources.includes('entsoe') ? 'entsoe' : (sources[0] as string);
    if (sources.length > 1) {
      this.notes.push(`${describe(sel)} is stored from ${sources.join(', ')}; used ${source} (choose with --source).`);
    }
    this.sourcesUsed.add(source);
    const out: Series[] = [];
    for (const r of rows.filter((row) => row.source === source)) {
      const s = await this.reader.readSeries(
        {
          source: r.source,
          metric: r.metric,
          area: r.area,
          ...(r.areaTo !== undefined ? { areaTo: r.areaTo } : {}),
          ...(r.psrType !== undefined ? { psrType: r.psrType } : {}),
          resolution: r.resolution,
        },
        this.range,
      );
      if (s !== undefined && s.points.length > 0) out.push(s);
    }
    return out.sort((a, b) => compareResolution(a.resolution, b.resolution));
  }

  /** Like `load`, but throws `NoDataError` with a fetch hint when nothing is stored. */
  async require(sel: SeriesSelection): Promise<Series[]> {
    const series = await this.load(sel);
    if (series.length === 0) throw missingData(sel, this.source);
    return series;
  }

  /** Areas that have a stored series of `metric` with `area` as the `from` side, sorted. */
  async areasTo(metric: MetricId, area: string): Promise<string[]> {
    this.coverageRows ??= this.reader.coverage();
    const rows = (await this.coverageRows).filter(
      (r) => r.metric === metric && r.area === area && r.areaTo !== undefined && (this.source === undefined || r.source === this.source),
    );
    return [...new Set(rows.map((r) => r.areaTo as string))].sort();
  }

  /** Areas that have a stored series of `metric` with `area` as the `to` side, sorted. */
  async areasFrom(metric: MetricId, area: string): Promise<string[]> {
    this.coverageRows ??= this.reader.coverage();
    const rows = (await this.coverageRows).filter(
      (r) => r.metric === metric && r.areaTo === area && (this.source === undefined || r.source === this.source),
    );
    return [...new Set(rows.map((r) => r.area))].sort();
  }

  /** Production types that have a stored series of `metric` for `area`, sorted. */
  async psrTypes(metric: MetricId, area: string): Promise<string[]> {
    this.coverageRows ??= this.reader.coverage();
    const rows = (await this.coverageRows).filter(
      (r) => r.metric === metric && r.area === area && r.psrType !== undefined && (this.source === undefined || r.source === this.source),
    );
    return [...new Set(rows.map((r) => r.psrType as string))].sort();
  }
}

export function describe(sel: SeriesSelection): string {
  return `${sel.metric}${sel.psrType !== undefined ? `/${sel.psrType}` : ''} for ${sel.area}${sel.areaTo !== undefined ? `>${sel.areaTo}` : ''}`;
}

export function missingData(sel: SeriesSelection, source?: SourceId): NoDataError {
  const area = sel.areaTo !== undefined ? `--area ${sel.area} --area-to ${sel.areaTo}` : `--area ${sel.area}`;
  const psr = sel.psrType !== undefined ? ` --psr-type ${sel.psrType}` : '';
  const from = source !== undefined ? ` from ${source}` : '';
  return new NoDataError(
    `The store has no ${describe(sel)}${from} in the requested range. ` +
      `Fetch it first, for example: gridlens fetch${source !== undefined ? ` --source ${source}` : ''} --metric ${sel.metric} ${area}${psr} --from <date>`,
  );
}

/** Reads outages through the reader, or throws a `ConfigError` when the reader cannot read outages. */
export async function loadOutages(reader: AnalysisReader, filter: OutageFilter): Promise<Outage[]> {
  if (reader.readOutages === undefined) throw new ConfigError('This store reader cannot read outages.');
  return reader.readOutages(filter);
}

/** Validates an area list for an analysis; at least one area. */
export function requireAreas(areas: readonly string[] | undefined, analysis: string): string[] {
  if (areas === undefined || areas.length === 0) throw new ConfigError(`The analysis '${analysis}' needs an area (--area).`);
  return [...areas];
}

/** Durations in hours, rounded for output. */
export function hours(ms: number): number {
  return round(ms / HOUR_MS, 4) as number;
}
