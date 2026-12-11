import { ConfigError, NoDataError, ParseError } from '../core/errors.js';
import type { Licence } from '../core/licence.js';
import { metricShapeIssue, type MetricId, type Unit } from '../core/metrics.js';
import { compareResolution, resolutionMs, type Resolution } from '../core/resolution.js';
import { assertValidSeries, compareSeries, type Point, type Series, type SourceId } from '../core/series.js';
import { getZone } from '../core/zones.js';
import type { Capability, SeriesQuery } from './types.js';

/** Identity and metadata of a series an adapter builds; the resolution and the points come from the data. */
export interface SeriesMeta {
  source: SourceId;
  metric: MetricId;
  area: string;
  areaTo?: string;
  psrType?: string;
  unit: Unit;
  licence: Licence;
}

/** Metadata of a series from `query` and the source's licence; the unit is MW unless `extra` says otherwise. */
export function seriesMeta(
  source: SourceId,
  query: SeriesQuery,
  licence: Licence,
  extra: Partial<SeriesMeta> = {},
): SeriesMeta {
  return { source, metric: query.metric, area: query.area, unit: 'MW', licence, ...extra };
}

/** A configured base URL without trailing slashes, so paths can be appended with `/`. */
export function trimBaseUrl(url: string): string {
  return url.replace(/\/+$/, '');
}

/** A raw value at a UTC instant (epoch ms), before the resolution is known. */
export interface RawPoint {
  t: number;
  v: number | null;
  /** The resolution the source states for this point (e.g. from its end time); wins over the inferred one. */
  res?: Resolution;
}

/**
 * Splits raw points by resolution, inferred from the spacing of the points. The step to the next point decides the
 * resolution of a point (the last point takes the one before it). `allowed` lists the resolutions the source
 * publishes; a step is mapped to the coarsest allowed resolution that divides it, so a gap in the data does not
 * create a coarser series. Resolutions of these sources only get finer over time (PT60M -> PT15M), so a later point is
 * never given a coarser resolution than an earlier one: a gap after the change stays at the finer resolution. A
 * lone point gets `fallback`. A point with an explicit `res` keeps it. Points are sorted; for a repeated `t` the last
 * value wins.
 */
export function splitByResolution(
  raw: readonly RawPoint[],
  allowed: readonly Resolution[],
  fallback: Resolution,
): Map<Resolution, Point[]> {
  const byT = new Map<number, RawPoint>();
  for (const p of raw) byT.set(p.t, p);
  const points = [...byT.values()].sort((a, b) => a.t - b.t);
  const fixed = [...allowed]
    .filter((r) => resolutionMs(r) !== undefined)
    .sort((a, b) => compareResolution(b, a)); // coarsest first
  const finest = fixed[fixed.length - 1] ?? fallback;
  const classify = (step: number): Resolution => fixed.find((r) => step % (resolutionMs(r) as number) === 0) ?? finest;

  const res: Resolution[] = [];
  for (let i = 0; i < points.length; i++) {
    const next = points[i + 1];
    const cur = points[i] as RawPoint;
    if (cur.res !== undefined) res.push(cur.res);
    else if (next !== undefined) res.push(classify(next.t - cur.t));
    else if (i > 0) res.push(res[i - 1] as Resolution);
    else res.push(fallback);
  }
  for (let i = 1; i < res.length; i++) {
    if (points[i]?.res !== undefined) continue;
    if (compareResolution(res[i] as Resolution, res[i - 1] as Resolution) > 0) res[i] = res[i - 1] as Resolution;
  }
  const out = new Map<Resolution, Point[]>();
  points.forEach((p, i) => {
    const r = res[i] as Resolution;
    let list = out.get(r);
    if (list === undefined) out.set(r, (list = []));
    list.push({ t: p.t, v: p.v });
  });
  return out;
}

/**
 * Builds validated series from raw points: one series per resolution, limited to `[start, end)`. The resolution is
 * inferred from all fetched points before the range is applied, so a point just outside the range (fetched on
 * purpose as lookahead) still tells the spacing of the last point inside it. Series without a point in the range are
 * dropped.
 */
export function buildSeries(
  meta: SeriesMeta,
  raw: readonly RawPoint[],
  range: { start: number; end: number },
  allowed: readonly Resolution[],
  fallback: Resolution,
): Series[] {
  const out: Series[] = [];
  for (const [resolution, all] of splitByResolution(raw, allowed, fallback)) {
    const points = all.filter((p) => p.t >= range.start && p.t < range.end);
    if (points.length === 0) continue;
    const s: Series = { ...meta, licence: { ...meta.licence }, resolution, points };
    if (meta.areaTo === undefined) delete s.areaTo;
    if (meta.psrType === undefined) delete s.psrType;
    assertValidSeries(s);
    out.push(s);
  }
  return out.sort((a, b) => compareResolution(b.resolution, a.resolution));
}

/**
 * The last step of every adapter's `fetch` (design §5.1): throws `NoDataError` when no series has a non-null point,
 * otherwise returns the series sorted by `compareSeries`.
 */
export function requireData(series: readonly Series[], source: SourceId, query: SeriesQuery): Series[] {
  if (series.length === 0 || series.every((s) => s.points.every((p) => p.v === null))) {
    const what = [query.metric, query.area, query.areaTo, query.psrType].filter(Boolean).join(' ');
    throw new NoDataError(`${source} has no data for ${what} in the requested period`);
  }
  return [...series].sort(compareSeries);
}

/**
 * Checks the query against the adapter's capabilities and the basic invariants (design §5.1): a non-empty range, a
 * metric and an area the adapter serves, `areaTo` (a registered zone) exactly for directional metrics, and `psrType`
 * (`B01`..`B25`) only for metrics split by production type. Throws `ConfigError`. Adapters call it before they look
 * at credentials or send a request.
 */
export function checkQuery(source: SourceId, capabilities: readonly Capability[], query: SeriesQuery): void {
  if (!Number.isFinite(query.start) || !Number.isFinite(query.end) || query.end <= query.start) {
    throw new ConfigError(`${source}: the period must be a non-empty range (start before end)`);
  }
  const cap = capabilities.find((c) => c.metric === query.metric);
  if (cap === undefined) throw new ConfigError(`${source} does not publish ${query.metric}`);
  if (!cap.areas.includes(query.area)) {
    throw new ConfigError(`${source} does not publish ${query.metric} for ${query.area}`);
  }
  const issue = metricShapeIssue(query.metric, query.areaTo, query.psrType);
  if (issue !== undefined) throw new ConfigError(`${source}: ${issue}`);
  if (query.areaTo !== undefined && getZone(query.areaTo)?.code !== query.areaTo) {
    throw new ConfigError(`${source}: areaTo '${query.areaTo}' is not a known bidding zone`);
  }
}

/** Throws `ConfigError` when the query asks for a value (a border, a production type) the source does not publish. */
export function requireSupported(source: SourceId, what: string, value: string, supported: readonly string[]): void {
  if (!supported.includes(value)) {
    throw new ConfigError(`${source} does not publish ${what} ${value} (it publishes: ${supported.join(', ') || 'none'})`);
  }
}

/** A finite number, or `null` for `null`, `undefined` or an empty string. Anything else throws `ParseError`. */
export function numberOrNull(value: unknown, what: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) throw new ParseError(`${what}: expected a number, got ${JSON.stringify(value)}`);
  return n;
}

/** Parses a JSON body, turning a syntax error into `ParseError`. */
export function parseJson<T>(text: string, source: SourceId): T {
  try {
    return JSON.parse(text) as T;
  } catch (cause) {
    throw new ParseError(`${source}: response is not valid JSON`, { cause });
  }
}

/** True when `value` is a plain object. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Negates a value, keeping `null` and avoiding `-0`. */
export function negate(v: number | null): number | null {
  return v === null ? null : v === 0 ? 0 : -v;
}

/** Scales a value, keeping `null`. Rounds away binary noise from unit conversions (GW to MW). */
export function scale(v: number | null, factor: number): number | null {
  return v === null ? null : Math.round(v * factor * 1e6) / 1e6;
}
