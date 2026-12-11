import { ParseError } from './errors.js';
import type { Licence } from './licence.js';
import { METRICS, aggregationForUnit, isMetricId, type Aggregation, type MetricId, type Unit } from './metrics.js';
import { compareResolution, isCalendarResolution, isResolution, resolutionMs, type Resolution } from './resolution.js';
import { DELIVERY_TIME_ZONE, addResolution, startOfCalendarPeriod, type Interval } from './time.js';

/** Data sources (design §1). Only those listed here can produce series. */
export const SOURCE_IDS = ['entsoe', 'energy-charts', 'energinet', 'neso', 'odre', 'fingrid'] as const;

export type SourceId = (typeof SOURCE_IDS)[number];

export function isSourceId(value: unknown): value is SourceId {
  return typeof value === 'string' && (SOURCE_IDS as readonly string[]).includes(value);
}

/** One value. `t` is the UTC start of the period in epoch ms; `v: null` is a gap reported by the source. */
export interface Point {
  t: number;
  v: number | null;
}

/** A time series of one metric, in one area, at one resolution (design §4.2). */
export interface Series {
  source: SourceId;
  metric: MetricId;
  /** Zone code from the registry, or a synchronous area for `frequency`. */
  area: string;
  /** Only for flows and exchanges. */
  areaTo?: string;
  /** Production type, ENTSO-E code B01..B25. */
  psrType?: string;
  resolution: Resolution;
  unit: Unit;
  licence: Licence;
  /** Sorted by `t`, no duplicates. */
  points: Point[];
}

/** Identity of a series: everything except the unit, the licence and the points. */
export function seriesKey(s: Pick<Series, 'source' | 'metric' | 'area' | 'areaTo' | 'psrType' | 'resolution'>): string {
  return [s.source, s.metric, s.area, s.areaTo ?? '', s.psrType ?? '', s.resolution].join('|');
}

/** Checks the invariants of a series and returns the problems found; an empty list means valid. */
export function validateSeries(s: Series): string[] {
  const issues: string[] = [];
  if (!isSourceId(s.source)) issues.push(`unknown source "${String(s.source)}"`);
  const metricOk = isMetricId(s.metric);
  if (!metricOk) issues.push(`unknown metric "${String(s.metric)}"`);
  if (!isResolution(s.resolution)) issues.push(`unknown resolution "${String(s.resolution)}"`);
  if (typeof s.area !== 'string' || s.area === '') issues.push('area is empty');
  if (metricOk) {
    const info = METRICS[s.metric];
    if (!(info.units as readonly string[]).includes(s.unit)) {
      issues.push(`unit "${String(s.unit)}" is not valid for ${s.metric} (expected ${info.units.join(' or ')})`);
    }
    if (info.directional && (s.areaTo === undefined || s.areaTo === '')) issues.push(`${s.metric} needs areaTo`);
    if (!info.directional && s.areaTo !== undefined) issues.push(`${s.metric} must not have areaTo`);
  }
  if (s.licence === null || typeof s.licence !== 'object' || typeof s.licence.redistributable !== 'boolean') {
    issues.push('licence is missing or has no redistributable flag');
  } else if (typeof s.licence.id !== 'string' || s.licence.id === '') {
    issues.push('licence has no id');
  }
  if (!Array.isArray(s.points)) {
    issues.push('points is not an array');
    return issues;
  }
  const step = isResolution(s.resolution) ? resolutionMs(s.resolution) : undefined;
  let prev: number | undefined;
  for (let i = 0; i < s.points.length; i++) {
    const p = s.points[i] as Point;
    if (!Number.isInteger(p.t)) {
      issues.push(`point ${i}: t is not an integer epoch ms`);
      continue;
    }
    if (p.v !== null && !Number.isFinite(p.v)) issues.push(`point ${i}: v is not a finite number or null`);
    if (prev !== undefined) {
      if (p.t === prev) issues.push(`point ${i}: duplicate t ${p.t}`);
      else if (p.t < prev) issues.push(`point ${i}: not sorted by t`);
      else if (step !== undefined && (p.t - prev) % step !== 0) {
        issues.push(`point ${i}: t is not on the ${s.resolution} grid of the previous point`);
      }
    }
    prev = p.t;
  }
  return issues;
}

/** Throws `ParseError` listing every problem when the series breaks an invariant. */
export function assertValidSeries(s: Series): void {
  const issues = validateSeries(s);
  if (issues.length > 0) {
    throw new ParseError(`Invalid series ${seriesKey(s)}: ${issues.join('; ')}`);
  }
}

/**
 * Merges two fetches of the same series. Where both have a point at the same `t`, the later fetch (`update`) wins,
 * including a `null` it reports. The licence and unit come from `update`. Throws `RangeError` when the keys differ.
 */
export function mergeSeries(base: Series, update: Series): Series {
  const kb = seriesKey(base);
  const ku = seriesKey(update);
  if (kb !== ku) throw new RangeError(`Cannot merge different series: ${kb} and ${ku}`);
  if (base.unit !== update.unit) {
    throw new RangeError(`Cannot merge ${kb}: unit changed from ${base.unit} to ${update.unit}`);
  }
  const byT = new Map<number, number | null>();
  for (const p of base.points) byT.set(p.t, p.v);
  for (const p of update.points) byT.set(p.t, p.v);
  const points = [...byT.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, v }));
  return { ...update, points };
}

/** Points with `start <= t < end`. */
export function sliceSeries(s: Series, start: number, end: number): Series {
  if (end < start) throw new RangeError(`end ${end} is before start ${start}`);
  return { ...s, points: s.points.filter((p) => p.t >= start && p.t < end).map((p) => ({ ...p })) };
}

export interface ResampleOptions {
  /** Defaults to `sum` for MWh and `mean` for everything else. */
  aggregation?: Aggregation;
  /** Time zone of calendar buckets (`P1D`, `P1M`, `P1Y`). Defaults to the delivery-day zone, Europe/Brussels. */
  timeZone?: string;
}

/**
 * Downsamples a series to a coarser resolution. Fixed targets must be whole multiples of the source resolution;
 * calendar targets bucket by the local day, month or year in `timeZone`. Nulls are skipped; a bucket with no value
 * at all is `null`. Buckets are not checked for completeness: a mean over a partly missing hour is still a mean.
 * Upsampling throws `RangeError`.
 */
export function resample(s: Series, target: Resolution, options: ResampleOptions = {}): Series {
  if (target === s.resolution) return { ...s, points: s.points.map((p) => ({ ...p })) };
  if (compareResolution(target, s.resolution) < 0) {
    throw new RangeError(`Cannot resample ${s.resolution} to the finer ${target}: only downsampling is supported`);
  }
  const timeZone = options.timeZone ?? DELIVERY_TIME_ZONE;
  const aggregation = options.aggregation ?? aggregationForUnit(s.unit);
  let bucketOf: (t: number) => number;
  if (isCalendarResolution(target)) {
    bucketOf = (t) => startOfCalendarPeriod(t, target, timeZone);
  } else {
    const targetMs = resolutionMs(target) as number;
    const sourceMs = resolutionMs(s.resolution);
    if (sourceMs === undefined || targetMs % sourceMs !== 0) {
      throw new RangeError(`${target} is not a whole multiple of ${s.resolution}`);
    }
    bucketOf = (t) => Math.floor(t / targetMs) * targetMs;
  }
  const buckets = new Map<number, { sum: number; n: number }>();
  for (const p of s.points) {
    const b = bucketOf(p.t);
    let acc = buckets.get(b);
    if (acc === undefined) {
      acc = { sum: 0, n: 0 };
      buckets.set(b, acc);
    }
    if (p.v !== null) {
      acc.sum += p.v;
      acc.n += 1;
    }
  }
  const points = [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([t, { sum, n }]) => ({ t, v: n === 0 ? null : aggregation === 'sum' ? sum : sum / n }));
  return { ...s, resolution: target, points };
}

export interface FindGapsOptions {
  /** Time zone for calendar resolutions. Defaults to Europe/Brussels. */
  timeZone?: string;
}

/**
 * Intervals without a value: periods with no point, and points whose value is `null`. Without `range` the search
 * runs from the first point to the end of the last one. Adjacent missing periods form one interval.
 */
export function findGaps(s: Series, range?: Interval, options: FindGapsOptions = {}): Interval[] {
  if (range !== undefined && range.end < range.start) {
    throw new RangeError(`range end ${range.end} is before start ${range.start}`);
  }
  const timeZone = options.timeZone ?? DELIVERY_TIME_ZONE;
  const next = (t: number): number => addResolution(t, s.resolution, 1, timeZone);
  const first = s.points[0];
  const last = s.points[s.points.length - 1];
  if (first === undefined || last === undefined) {
    return range !== undefined && range.end > range.start ? [{ start: range.start, end: range.end }] : [];
  }
  const start = range?.start ?? first.t;
  const end = range?.end ?? next(last.t);
  const gaps: Interval[] = [];
  let cursor = start;
  for (const p of s.points) {
    if (p.v === null) continue;
    const pEnd = next(p.t);
    if (pEnd <= cursor) continue;
    if (p.t >= end) break;
    if (p.t > cursor) gaps.push({ start: cursor, end: p.t });
    cursor = pEnd;
  }
  if (cursor < end) gaps.push({ start: cursor, end });
  return gaps;
}
