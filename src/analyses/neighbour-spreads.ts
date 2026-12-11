import type { Series } from '../core/series.js';
import type { Interval } from '../core/time.js';
import { buildResult, correlation, hourlyMeans, mean, round, toPeriods, type AnalysisResult } from './common.js';

/** Price differences below this (in the price unit) count as converged. */
export const CONVERGENCE_TOLERANCE = 0.01;

export interface NeighbourBorderInput {
  area: string;
  areaTo: string;
  priceFrom: Series[];
  priceTo: Series[];
  /** Physical flow from `area` to `areaTo`. */
  flowForward: Series[];
  /** Physical flow from `areaTo` to `area`. */
  flowBackward: Series[];
}

export interface NeighbourSpreadRow {
  area: string;
  areaTo: string;
  unit: string;
  /** Hours with both prices. */
  hours: number;
  /** Mean of price(areaTo) − price(area). */
  meanSpread: number | null;
  meanAbsSpread: number | null;
  /** Share of hours with |spread| below the convergence tolerance. */
  convergedShare: number | null;
  /** Hours with both prices and a net flow. */
  flowHours: number;
  /** Mean net flow from `area` to `areaTo`, MW. */
  meanNetFlow: number | null;
  /** Hours with a spread where the net flow runs from the cheaper to the dearer zone. */
  flowToHighPriceHours: number;
  /** Hours with a spread where the net flow runs from the dearer to the cheaper zone. */
  adverseFlowHours: number;
  /** Pearson correlation of hourly spread and net flow. */
  correlation: number | null;
}

export interface NeighbourSpreadsData {
  tolerance: number;
  rows: NeighbourSpreadRow[];
}

/**
 * Price spreads between neighbouring zones and the direction of physical flows, per hour (design §10, analysis 3).
 * Prices and flows are averaged per UTC hour; hours that are not fully covered are left out. The net flow is
 * flow(area → areaTo) − flow(areaTo → area); a direction without any stored series counts as zero.
 */
export function neighbourSpreads(
  borders: readonly NeighbourBorderInput[],
  options: { range?: Interval } = {},
): AnalysisResult<NeighbourSpreadsData> {
  const notes: string[] = [];
  const used: Series[] = [];
  const rows: NeighbourSpreadRow[] = [];
  for (const b of borders) {
    const label = `${b.area}>${b.areaTo}`;
    if (b.priceFrom.length === 0 || b.priceTo.length === 0) {
      notes.push(`${label}: prices of ${b.priceFrom.length === 0 ? b.area : b.areaTo} are missing; the border is left out.`);
      continue;
    }
    const unitFrom = [...new Set(b.priceFrom.map((s) => s.unit))].join(',');
    const unitTo = [...new Set(b.priceTo.map((s) => s.unit))].join(',');
    if (unitFrom !== unitTo) {
      notes.push(`${label}: prices are in ${unitFrom} and ${unitTo}; spreads across currencies are not computed.`);
      continue;
    }
    used.push(...b.priceFrom, ...b.priceTo, ...b.flowForward, ...b.flowBackward);
    const pa = hourlyMeans(toPeriods(b.priceFrom));
    const pb = hourlyMeans(toPeriods(b.priceTo));
    const hasFlow = b.flowForward.length > 0 || b.flowBackward.length > 0;
    if (!hasFlow) notes.push(`${label}: no physical flows stored; flow statistics are not computed.`);
    else if (b.flowForward.length === 0 || b.flowBackward.length === 0) {
      const missing = b.flowForward.length === 0 ? label : `${b.areaTo}>${b.area}`;
      notes.push(`No physical flow ${missing} stored; counted as zero.`);
    }
    const ff = b.flowForward.length > 0 ? hourlyMeans(toPeriods(b.flowForward)) : undefined;
    const fb = b.flowBackward.length > 0 ? hourlyMeans(toPeriods(b.flowBackward)) : undefined;

    const spreads: number[] = [];
    const flowSpreads: number[] = [];
    const flows: number[] = [];
    let converged = 0;
    let toHigh = 0;
    let adverse = 0;
    for (const [h, a] of pa) {
      const p = pb.get(h);
      if (p === undefined) continue;
      const spread = p - a;
      spreads.push(spread);
      if (Math.abs(spread) < CONVERGENCE_TOLERANCE) converged++;
      if (!hasFlow) continue;
      const fwd = ff === undefined ? 0 : ff.get(h);
      const bwd = fb === undefined ? 0 : fb.get(h);
      if (fwd === undefined || bwd === undefined) continue;
      const net = fwd - bwd;
      flowSpreads.push(spread);
      flows.push(net);
      if (Math.abs(spread) >= CONVERGENCE_TOLERANCE && net !== 0) {
        if (Math.sign(net) === Math.sign(spread)) toHigh++;
        else adverse++;
      }
    }
    rows.push({
      area: b.area,
      areaTo: b.areaTo,
      unit: unitFrom,
      hours: spreads.length,
      meanSpread: round(mean(spreads), 2),
      meanAbsSpread: round(mean(spreads.map(Math.abs)), 2),
      convergedShare: spreads.length > 0 ? round(converged / spreads.length, 4) : null,
      flowHours: flows.length,
      meanNetFlow: round(mean(flows), 1),
      flowToHighPriceHours: toHigh,
      adverseFlowHours: adverse,
      correlation: round(correlation(flowSpreads, flows), 4),
    });
  }
  return buildResult('neighbour-spreads', { tolerance: CONVERGENCE_TOLERANCE }, used, notes, {
    tolerance: CONVERGENCE_TOLERANCE,
    rows,
  }, options);
}
