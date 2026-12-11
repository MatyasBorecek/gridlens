import type { Series } from '../core/series.js';
import { DELIVERY_TIME_ZONE, type Interval } from '../core/time.js';
import {
  WIND_SOLAR_PSR_TYPES,
  buildResult,
  hours,
  meanOver,
  monthOf,
  round,
  toPeriods,
  type AnalysisResult,
  type Period,
} from './common.js';

/** The series of one zone for `negativePrices`. Generation is keyed by production type (B16, B18, B19). */
export interface NegativePricesZoneInput {
  area: string;
  price: Series[];
  /** Actual wind and solar generation per production type. A type that is absent counts as zero generation. */
  windSolar?: Partial<Record<(typeof WIND_SOLAR_PSR_TYPES)[number], Series[]>>;
  load?: Series[];
}

export interface NegativePricesRow {
  area: string;
  /** Calendar month in the CET delivery calendar, `YYYY-MM`. */
  month: string;
  unit: string;
  /** Hours with a price (time-weighted, so a 15-minute period counts as 0.25 h). */
  pricedHours: number;
  /** Hours with a price below zero. */
  negativeHours: number;
  /** `negativeHours / pricedHours`. */
  negativeShare: number | null;
  /** Hours with a price of exactly zero. */
  zeroHours: number;
  minPrice: number | null;
  /** Time-weighted mean of the negative prices. */
  meanNegativePrice: number | null;
  /** Mean wind and solar share of load over the priced periods where it is known. */
  windSolarShare: number | null;
  /** The same share over the negative-price periods only. */
  windSolarShareNegative: number | null;
  /** Hours for which the wind and solar share is known. */
  shareHours: number;
}

export interface NegativePricesData {
  rows: NegativePricesRow[];
}

interface Acc {
  unit: string;
  priced: number;
  negative: number;
  zero: number;
  min: number;
  negSum: number;
  share: { sum: number; ms: number };
  shareNeg: { sum: number; ms: number };
}

/**
 * Negative day-ahead prices per zone and CET month: how often prices are below zero and how that relates to the
 * share of wind and solar in the load (design §10, analysis 1). Shares are computed per price period from actual
 * generation (B16 + B18 + B19) over actual load, both averaged over the period; a period without complete
 * generation and load data gets no share.
 */
export function negativePrices(
  zones: readonly NegativePricesZoneInput[],
  options: { range?: Interval } = {},
): AnalysisResult<NegativePricesData> {
  const notes: string[] = [];
  const used: Series[] = [];
  const rows: NegativePricesRow[] = [];
  for (const zone of zones) {
    if (zone.price.length === 0) {
      notes.push(`No day-ahead prices for ${zone.area}; the zone is left out.`);
      continue;
    }
    used.push(...zone.price);
    const units = new Set(zone.price.map((s) => s.unit));
    const unit = [...units].join(',');
    const prices = toPeriods(zone.price);
    const gen: Period[][] = [];
    const missingTypes: string[] = [];
    for (const psr of WIND_SOLAR_PSR_TYPES) {
      const series = zone.windSolar?.[psr] ?? [];
      if (series.length === 0) missingTypes.push(psr);
      else {
        used.push(...series);
        gen.push(toPeriods(series));
      }
    }
    const load = zone.load ?? [];
    used.push(...load);
    const loadPeriods = toPeriods(load);
    const withShare = gen.length > 0 && loadPeriods.length > 0;
    if (load.length === 0) notes.push(`No actual load for ${zone.area}; wind and solar shares are not computed.`);
    else if (gen.length === 0) notes.push(`No wind or solar generation for ${zone.area}; shares are not computed.`);
    else if (missingTypes.length > 0) {
      notes.push(`No generation of type ${missingTypes.join(', ')} for ${zone.area}; counted as zero.`);
    }

    const months = new Map<string, Acc>();
    let skippedShares = 0;
    for (const p of prices) {
      const key = monthOf(p.start, DELIVERY_TIME_ZONE);
      let acc = months.get(key);
      if (acc === undefined) {
        acc = {
          unit,
          priced: 0,
          negative: 0,
          zero: 0,
          min: Infinity,
          negSum: 0,
          share: { sum: 0, ms: 0 },
          shareNeg: { sum: 0, ms: 0 },
        };
        months.set(key, acc);
      }
      const ms = p.end - p.start;
      acc.priced += ms;
      acc.min = Math.min(acc.min, p.v);
      if (p.v < 0) {
        acc.negative += ms;
        acc.negSum += p.v * ms;
      } else if (p.v === 0) acc.zero += ms;
      if (!withShare) continue;
      const share = windSolarShare(gen, loadPeriods, p.start, p.end);
      if (share === undefined) {
        skippedShares++;
        continue;
      }
      acc.share.sum += share * ms;
      acc.share.ms += ms;
      if (p.v < 0) {
        acc.shareNeg.sum += share * ms;
        acc.shareNeg.ms += ms;
      }
    }
    if (skippedShares > 0) {
      notes.push(`${zone.area}: ${skippedShares} price period(s) have no complete generation and load data; no share for them.`);
    }
    for (const [month, acc] of [...months].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      rows.push({
        area: zone.area,
        month,
        unit: acc.unit,
        pricedHours: hours(acc.priced),
        negativeHours: hours(acc.negative),
        negativeShare: acc.priced > 0 ? round(acc.negative / acc.priced, 4) : null,
        zeroHours: hours(acc.zero),
        minPrice: round(acc.min, 2),
        meanNegativePrice: acc.negative > 0 ? round(acc.negSum / acc.negative, 2) : null,
        windSolarShare: acc.share.ms > 0 ? round(acc.share.sum / acc.share.ms, 4) : null,
        windSolarShareNegative: acc.shareNeg.ms > 0 ? round(acc.shareNeg.sum / acc.shareNeg.ms, 4) : null,
        shareHours: hours(acc.share.ms),
      });
    }
  }
  return buildResult('negative-prices', {}, used, notes, { rows }, options);
}

/** Wind and solar generation over load during `[start, end)`, or `undefined` when a series does not cover it. */
export function windSolarShare(gen: readonly Period[][], load: readonly Period[], start: number, end: number): number | undefined {
  const l = meanOver(load, start, end);
  if (l === undefined || l <= 0) return undefined;
  let sum = 0;
  for (const g of gen) {
    const v = meanOver(g, start, end);
    if (v === undefined) return undefined;
    sum += v;
  }
  return sum / l;
}
