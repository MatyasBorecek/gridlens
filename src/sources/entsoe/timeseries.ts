import { ParseError } from '../../core/errors.js';
import { ENTSOE_TP_LICENCE } from '../../core/licence.js';
import type { Unit } from '../../core/metrics.js';
import type { Resolution } from '../../core/resolution.js';
import { mergeSeries, seriesKey, type Point, type Series } from '../../core/series.js';
import { deliveryDayOf } from '../../core/time.js';
import type { EntsoeMetric } from './params.js';
import { child, children, expandPeriod, text, type XmlNode } from './xml.js';

/** Conversion of ENTSO-E TimeSeries (one document, or every page of one chunk) into gridlens series (design §6). */

/** First delivery day on which day-ahead prices are taken at PT15M where both resolutions are published. */
export const PRICE_PT15M_FROM = '2025-10-01';

const PRICE_METRIC: EntsoeMetric = 'price.dayAhead';
const PSR_METRICS = new Set<EntsoeMetric>(['generation.actual', 'generation.forecastWindSolar', 'capacity.installed']);

export interface ConvertTarget {
  metric: EntsoeMetric;
  area: string;
  areaTo?: string;
  /** Only TimeSeries of this production type are kept, when set. */
  psrType?: string;
  /** Half-open interval: points whose period does not overlap it are dropped. */
  start: number;
  end: number;
}

function unitOf(ts: XmlNode, metric: EntsoeMetric, where: string): Unit {
  if (metric === PRICE_METRIC) {
    const currency = text(ts, 'currency_Unit.name');
    const measure = text(ts, 'price_Measure_Unit.name');
    if (measure === 'MWH' && currency === 'EUR') return 'EUR/MWh';
    if (measure === 'MWH' && currency === 'GBP') return 'GBP/MWh';
    throw new ParseError(`${where}: unsupported price unit ${currency ?? '?'}/${measure ?? '?'}`);
  }
  const unit = text(ts, 'quantity_Measure_Unit.name') ?? text(ts, 'measurement_Unit.name');
  if (unit === 'MAW') return 'MW';
  throw new ParseError(`${where}: unsupported quantity unit ${unit ?? '(none)'}`);
}

interface Bucket {
  template: Omit<Series, 'points'>;
  values: Map<number, number | null>;
}

/**
 * Series of one document, one per resolution (and per psrType where the metric has one).
 *
 * - `generation.actual`: a TimeSeries with `outBiddingZone_Domain.mRID` is consumption (for example pumping), not
 *   generation, and is left out.
 * - `congestion.redispatchVolume`: the quantities of all TimeSeries are summed per timestamp, so the series is the
 *   total published volume regardless of `flowDirection`.
 * - Everything else: a later TimeSeries overwrites an earlier one at the same timestamp, except that a gap
 *   (`null`) never replaces a value.
 */
export function convertTimeSeries(doc: XmlNode, target: ConvertTarget): Series[] {
  const valueTag = target.metric === PRICE_METRIC ? 'price.amount' : 'quantity';
  const sum = target.metric === 'congestion.redispatchVolume';
  const buckets = new Map<string, Bucket>();

  children(doc, 'TimeSeries').forEach((ts, index) => {
    const where = `TimeSeries ${index + 1}`;
    if (target.metric === 'generation.actual' && text(ts, 'outBiddingZone_Domain.mRID') !== undefined) return;
    const psrType = PSR_METRICS.has(target.metric) ? text(child(ts, 'MktPSRType'), 'psrType') : undefined;
    if (target.psrType !== undefined && psrType !== undefined && psrType !== target.psrType) return;
    const unit = unitOf(ts, target.metric, where);
    const curveType = text(ts, 'curveType') ?? 'A01';

    for (const period of children(ts, 'Period')) {
      const expanded = expandPeriod(period, curveType, valueTag, where);
      const template: Omit<Series, 'points'> = {
        source: 'entsoe',
        metric: target.metric,
        area: target.area,
        ...(target.areaTo !== undefined ? { areaTo: target.areaTo } : {}),
        ...(psrType !== undefined ? { psrType } : {}),
        resolution: expanded.resolution,
        unit,
        licence: ENTSOE_TP_LICENCE,
      };
      const key = seriesKey(template);
      let bucket = buckets.get(key);
      if (bucket === undefined) {
        bucket = { template, values: new Map() };
        buckets.set(key, bucket);
      } else if (bucket.template.unit !== unit) {
        throw new ParseError(`${where}: unit ${unit} differs from ${bucket.template.unit} in the same series`);
      }
      for (const p of expanded.points) {
        if (p.tEnd <= target.start || p.t >= target.end) continue;
        const previous = bucket.values.get(p.t);
        // A gap (`null`) never replaces a published value; otherwise a later TimeSeries wins, or adds when summing.
        if (previous === undefined || previous === null) bucket.values.set(p.t, p.v);
        else if (p.v !== null) bucket.values.set(p.t, sum ? previous + p.v : p.v);
      }
    }
  });

  const series: Series[] = [];
  for (const { template, values } of buckets.values()) {
    if (values.size === 0) continue;
    const points: Point[] = [...values.entries()].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, v }));
    series.push({ ...template, points });
  }
  return series;
}

/** Merges series of several documents (chunks, pages) by key; a later one wins on the same timestamp. */
export function mergeAll(series: readonly Series[]): Series[] {
  const merged = new Map<string, Series>();
  for (const s of series) {
    const key = seriesKey(s);
    const current = merged.get(key);
    merged.set(key, current === undefined ? s : mergeSeries(current, s));
  }
  return sortSeries([...merged.values()]);
}

export function sortSeries(series: Series[]): Series[] {
  return series.sort((a, b) => seriesKey(a).localeCompare(seriesKey(b)));
}

/**
 * Day-ahead prices published at both PT60M and PT15M for the same delivery day: keep PT60M before delivery day
 * 2025-10-01 and PT15M from that day on (the switch of the single day-ahead coupling to a 15-minute market time
 * unit, docs/sources.md). Days published at only one resolution keep it. Series left empty are dropped.
 */
export function applyPriceResolutionRule(series: readonly Series[]): Series[] {
  const prices = series.filter((s) => s.metric === PRICE_METRIC);
  const hourly = prices.filter((s) => s.resolution === 'PT60M');
  const quarter = prices.filter((s) => s.resolution === 'PT15M');
  if (hourly.length === 0 || quarter.length === 0) return [...series];

  const daysOf = (list: Series[]): Set<string> =>
    new Set(list.flatMap((s) => s.points.map((p) => deliveryDayOf(p.t).date)));
  const quarterDays = daysOf(quarter);
  const both = new Set([...daysOf(hourly)].filter((day) => quarterDays.has(day)));
  const drop = (resolution: Resolution, date: string): boolean =>
    both.has(date) && (resolution === 'PT60M' ? date >= PRICE_PT15M_FROM : date < PRICE_PT15M_FROM);

  return series
    .map((s) => {
      if (s.metric !== PRICE_METRIC || (s.resolution !== 'PT60M' && s.resolution !== 'PT15M')) return s;
      return { ...s, points: s.points.filter((p) => !drop(s.resolution, deliveryDayOf(p.t).date)) };
    })
    .filter((s) => s.points.length > 0);
}
