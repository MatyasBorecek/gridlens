import { latestOutageVersions, type Outage } from '../core/outage.js';
import type { Series } from '../core/series.js';
import type { Interval } from '../core/time.js';
import { HOUR_MS, buildResult, hourlyMeans, mean, round, toPeriods, type AnalysisResult } from './common.js';

/** Utilisation (scheduled exchange / offered capacity) at or above which an hour counts as congested. */
export const DEFAULT_CONGESTION_THRESHOLD = 0.99;

export interface BorderDirectionInput {
  from: string;
  to: string;
  /** Scheduled commercial exchange from → to. */
  exchange: Series[];
  /** Day-ahead offered capacity from → to. */
  capacity: Series[];
  priceFrom: Series[];
  priceTo: Series[];
}

export interface BorderCapacityInput {
  directions: BorderDirectionInput[];
  /** Transmission outages stored for the border, in either direction. Only active, latest revisions are used. */
  outages?: Outage[];
}

export interface BorderCapacityRow {
  from: string;
  to: string;
  /** Hours with exchange and a positive offered capacity. */
  hours: number;
  meanCapacityMw: number | null;
  meanExchangeMw: number | null;
  meanUtilisation: number | null;
  congestedHours: number;
  congestedShare: number | null;
  /** Mean of price(to) − price(from) in congested and in other hours. */
  meanSpreadCongested: number | null;
  meanSpreadUncongested: number | null;
  /** Hours (of `hours`) with at least one active transmission outage on the border. */
  outageHours: number;
  congestedOutageHours: number;
}

export interface BorderCapacityData {
  threshold: number;
  rows: BorderCapacityRow[];
}

/**
 * How often a border is used up to the day-ahead offered capacity, and the price spread across it (design §10,
 * analysis 6). Hourly means of scheduled exchange and offered capacity per direction; an hour is congested when
 * exchange / capacity reaches the threshold. Optional context: published transmission outages on the border.
 */
export function borderCapacity(
  input: BorderCapacityInput,
  options: { threshold?: number; range?: Interval } = {},
): AnalysisResult<BorderCapacityData> {
  const threshold = options.threshold ?? DEFAULT_CONGESTION_THRESHOLD;
  const notes: string[] = [];
  const used: Series[] = [];
  const rows: BorderCapacityRow[] = [];
  const outages = latestOutageVersions(input.outages ?? []).filter(
    (o) => o.assetKind === 'transmission' && o.status === 'active',
  );
  for (const d of input.directions) {
    const label = `${d.from}>${d.to}`;
    if (d.exchange.length === 0 || d.capacity.length === 0) {
      notes.push(`${label}: ${d.exchange.length === 0 ? 'scheduled exchange' : 'offered capacity'} is missing; the direction is left out.`);
      continue;
    }
    used.push(...d.exchange, ...d.capacity, ...d.priceFrom, ...d.priceTo);
    const exchange = hourlyMeans(toPeriods(d.exchange));
    const capacity = hourlyMeans(toPeriods(d.capacity));
    const pf = hourlyMeans(toPeriods(d.priceFrom));
    const pt = hourlyMeans(toPeriods(d.priceTo));
    const units = (series: Series[]): string => [...new Set(series.map((s) => s.unit))].sort().join();
    const withPrices = d.priceFrom.length > 0 && d.priceTo.length > 0;
    const sameUnit = withPrices && units(d.priceFrom) === units(d.priceTo);
    if (!withPrices) notes.push(`${label}: prices are missing; spreads are not computed.`);
    else if (!sameUnit) notes.push(`${label}: prices are in different currencies; spreads are not computed.`);
    const caps: number[] = [];
    const flows: number[] = [];
    const utils: number[] = [];
    const spreadCong: number[] = [];
    const spreadFree: number[] = [];
    let congested = 0;
    let zeroCapacity = 0;
    let outageHours = 0;
    let congestedOutage = 0;
    for (const [h, cap] of capacity) {
      const ex = exchange.get(h);
      if (ex === undefined) continue;
      if (cap <= 0) {
        zeroCapacity++;
        continue;
      }
      caps.push(cap);
      flows.push(ex);
      const u = ex / cap;
      utils.push(u);
      const isCongested = u >= threshold;
      if (isCongested) congested++;
      const hasOutage = outages.some(
        (o) =>
          ((o.area === d.from && o.areaTo === d.to) || (o.area === d.to && o.areaTo === d.from)) &&
          o.start < h + HOUR_MS &&
          o.end > h,
      );
      if (hasOutage) {
        outageHours++;
        if (isCongested) congestedOutage++;
      }
      if (!sameUnit) continue;
      const a = pf.get(h);
      const b = pt.get(h);
      if (a === undefined || b === undefined) continue;
      (isCongested ? spreadCong : spreadFree).push(b - a);
    }
    if (zeroCapacity > 0) notes.push(`${label}: ${zeroCapacity} hour(s) with zero offered capacity are left out.`);
    rows.push({
      from: d.from,
      to: d.to,
      hours: caps.length,
      meanCapacityMw: round(mean(caps), 1),
      meanExchangeMw: round(mean(flows), 1),
      meanUtilisation: round(mean(utils), 4),
      congestedHours: congested,
      congestedShare: caps.length > 0 ? round(congested / caps.length, 4) : null,
      meanSpreadCongested: round(mean(spreadCong), 2),
      meanSpreadUncongested: round(mean(spreadFree), 2),
      outageHours,
      congestedOutageHours: congestedOutage,
    });
  }
  return buildResult('border-capacity', { threshold }, used, notes, { threshold, rows }, {
    ...(options.range !== undefined ? { range: options.range } : {}),
    outages,
  });
}
