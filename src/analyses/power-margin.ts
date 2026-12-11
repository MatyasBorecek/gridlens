import { latestOutageVersions, type Outage } from '../core/outage.js';
import type { Series } from '../core/series.js';
import { toIso, type Interval } from '../core/time.js';
import {
  HOUR_MS,
  WIND_SOLAR_PSR_TYPES,
  buildResult,
  hourlyMeans,
  latestAtOrBefore,
  mean,
  monthOf,
  percentileSorted,
  round,
  toPeriods,
  type AnalysisResult,
} from './common.js';

type WindSolarPsr = (typeof WIND_SOLAR_PSR_TYPES)[number];

export interface PowerMarginInput {
  area: string;
  /** Day-ahead load forecast. Required. */
  loadForecast: Series[];
  /** Day-ahead wind and solar forecast per production type; a missing type counts as zero. */
  windSolarForecast: Partial<Record<WindSolarPsr, Series[]>>;
  /** Installed capacity per production type (wind and solar types are ignored here). */
  installed: Record<string, Series[]>;
  /** Generation- or production-unit outages of the area. Only active, latest revisions are used. */
  outages: Outage[];
}

export interface PowerMarginRow {
  area: string;
  /** Calendar month `YYYY-MM` in the CET delivery calendar, or `all`. */
  month: string;
  hours: number;
  minMarginMw: number | null;
  minAt: string | null;
  meanMarginMw: number | null;
  p5MarginMw: number | null;
  negativeHours: number;
  meanLoadMw: number | null;
  meanDispatchableMw: number | null;
  meanUnavailableMw: number | null;
  meanWindSolarMw: number | null;
}

export interface PowerMarginData {
  area: string;
  /**
   * Which outage records were subtracted: production units, generation units, both (each hour uses production units
   * when any touches it, else generation units), or none.
   */
  outageAssetKind: 'production' | 'generation' | 'mixed' | null;
  rows: PowerMarginRow[];
}

interface HourValues {
  h: number;
  margin: number;
  load: number;
  dispatchable: number;
  unavailable: number;
  windSolar: number;
}

/**
 * A rough day-ahead power margin from public data (design §10, analysis 7): installed capacity of the non-wind,
 * non-solar production types, minus the capacity published as unavailable in unit outages, plus the wind and solar
 * forecast, minus the load forecast, per hour. It is an indicator, not an adequacy assessment: installed capacity is
 * not available capacity, and imports, storage and reserves are not modelled.
 */
export function powerMargin(input: PowerMarginInput, options: { range?: Interval } = {}): AnalysisResult<PowerMarginData> {
  const notes: string[] = [];
  const used: Series[] = [...input.loadForecast];
  const load = hourlyMeans(toPeriods(input.loadForecast));

  const ws: Map<number, number>[] = [];
  for (const psr of WIND_SOLAR_PSR_TYPES) {
    const series = input.windSolarForecast[psr] ?? [];
    if (series.length === 0) {
      notes.push(`${input.area}: no wind and solar forecast for ${psr}; it counts as zero.`);
      continue;
    }
    used.push(...series);
    ws.push(hourlyMeans(toPeriods(series)));
  }

  const dispatchablePsr = Object.keys(input.installed)
    .filter((p) => !(WIND_SOLAR_PSR_TYPES as readonly string[]).includes(p) && (input.installed[p] ?? []).length > 0)
    .sort();
  const installed = dispatchablePsr.map((p) => {
    const series = input.installed[p] as Series[];
    used.push(...series);
    return toPeriods(series);
  });
  if (dispatchablePsr.length === 0) notes.push(`${input.area}: no installed capacity of dispatchable production types.`);

  const latest = latestOutageVersions(input.outages).filter(
    (o) => o.status === 'active' && o.area === input.area && (o.assetKind === 'production' || o.assetKind === 'generation'),
  );
  const windSolarUnits = latest.filter((o) => o.psrType !== null && (WIND_SOLAR_PSR_TYPES as readonly string[]).includes(o.psrType));
  // An outage of a type without installed capacity would subtract capacity that was never added.
  const otherType = latest.filter(
    (o) => o.psrType !== null && !windSolarUnits.includes(o) && !dispatchablePsr.includes(o.psrType),
  );
  const outages = latest.filter((o) => !windSolarUnits.includes(o) && !otherType.includes(o));
  if (otherType.length > 0) {
    const types = [...new Set(otherType.map((o) => o.psrType as string))].sort().join(', ');
    notes.push(`${input.area}: ${otherType.length} outage record(s) of type ${types} have no installed capacity and are left out.`);
  }
  const production = outages.filter((o) => o.assetKind === 'production');
  const generation = outages.filter((o) => o.assetKind === 'generation');
  if (latest.length === 0) notes.push(`${input.area}: no unit outages stored; nothing is subtracted for outages.`);
  const unknown = outages.filter((o) => o.unavailableMw === null).length;
  if (unknown > 0) notes.push(`${input.area}: ${unknown} outage record(s) publish no unavailable capacity and count as zero.`);

  const values: HourValues[] = [];
  const noCapacityYet = new Set<string>();
  let incomplete = 0;
  let productionHours = 0;
  let generationHours = 0;
  for (const [h, l] of load) {
    let windSolar = 0;
    let missing = false;
    for (const m of ws) {
      const v = m.get(h);
      if (v === undefined) missing = true;
      else windSolar += v;
    }
    if (missing) {
      incomplete++;
      continue;
    }
    let dispatchable = 0;
    installed.forEach((periods, i) => {
      const v = latestAtOrBefore(periods, h);
      // A type first published after this hour counts as zero here.
      if (v === undefined) noCapacityYet.add(dispatchablePsr[i] as string);
      else dispatchable += v;
    });
    // Production units where any production-unit outage touches the hour, else generation units: a generation unit
    // belongs to a production unit, so using both would count the same capacity twice.
    const end = h + HOUR_MS;
    const touches = (o: Outage) => o.start < end && o.end > h;
    const hourProduction = production.filter(touches);
    const hourOutages = hourProduction.length > 0 ? hourProduction : generation.filter(touches);
    if (hourProduction.length > 0) productionHours++;
    else if (hourOutages.length > 0) generationHours++;
    const unavailable = unavailableInHour(hourOutages, h);
    values.push({ h, load: l, windSolar, dispatchable, unavailable, margin: dispatchable - unavailable + windSolar - l });
  }
  const outageAssetKind: PowerMarginData['outageAssetKind'] =
    productionHours > 0 && generationHours > 0
      ? 'mixed'
      : productionHours > 0
        ? 'production'
        : generationHours > 0
          ? 'generation'
          : null;
  if (outageAssetKind === 'mixed') {
    notes.push(
      `${input.area}: production-unit outages are used in ${productionHours} hour(s), generation-unit outages in ${generationHours} hour(s) without production-unit outages.`,
    );
  } else if (outageAssetKind === 'production' && generation.length > 0) {
    notes.push(`${input.area}: production-unit outages are used; generation-unit outages are left out to avoid double counting.`);
  }
  if (noCapacityYet.size > 0) {
    notes.push(
      `${input.area}: no installed capacity of ${[...noCapacityYet].sort().join(', ')} at or before some hours; it counts as zero there.`,
    );
  }
  if (incomplete > 0) notes.push(`${input.area}: ${incomplete} hour(s) without a complete wind and solar forecast are left out.`);

  const byMonth = new Map<string, HourValues[]>();
  for (const v of values) {
    const m = monthOf(v.h);
    byMonth.set(m, [...(byMonth.get(m) ?? []), v]);
  }
  const rows = [...[...byMonth].sort((a, b) => a[0].localeCompare(b[0])).map(([m, vs]) => row(input.area, m, vs))];
  if (byMonth.size > 1) rows.push(row(input.area, 'all', values));

  return buildResult('power-margin', { area: input.area }, used, notes, { area: input.area, outageAssetKind, rows }, {
    ...(options.range !== undefined ? { range: options.range } : {}),
    outages,
  });
}

/**
 * Unavailable MW in the hour from `h`, time-weighted. Records of the same unit (asset, or document when the asset is
 * unknown) do not add up: at each moment the largest one counts, capped at the unit's nominal power when published.
 */
function unavailableInHour(outages: readonly Outage[], h: number): number {
  const end = h + HOUR_MS;
  const byUnit = new Map<string, { start: number; end: number; mw: number }[]>();
  for (const o of outages) {
    if (o.unavailableMw === null) continue;
    const mw = o.nominalMw !== null ? Math.min(o.unavailableMw, o.nominalMw) : o.unavailableMw;
    const key = o.assetId ?? `doc:${o.documentId}`;
    byUnit.set(key, [...(byUnit.get(key) ?? []), { start: Math.max(o.start, h), end: Math.min(o.end, end), mw }]);
  }
  let total = 0;
  for (const windows of byUnit.values()) {
    const cuts = [...new Set(windows.flatMap((w) => [w.start, w.end]))].sort((a, b) => a - b);
    for (let i = 0; i + 1 < cuts.length; i++) {
      const a = cuts[i] as number;
      const b = cuts[i + 1] as number;
      let max = 0;
      for (const w of windows) if (w.start <= a && w.end >= b) max = Math.max(max, w.mw);
      total += (max * (b - a)) / HOUR_MS;
    }
  }
  return total;
}

function row(area: string, month: string, vs: HourValues[]): PowerMarginRow {
  let min: HourValues | undefined;
  for (const v of vs) if (min === undefined || v.margin < min.margin) min = v;
  const sorted = vs.map((v) => v.margin).sort((a, b) => a - b);
  return {
    area,
    month,
    hours: vs.length,
    minMarginMw: round(min?.margin, 1),
    minAt: min !== undefined ? toIso(min.h) : null,
    meanMarginMw: round(mean(vs.map((v) => v.margin)), 1),
    p5MarginMw: round(percentileSorted(sorted, 0.05), 1),
    negativeHours: vs.filter((v) => v.margin < 0).length,
    meanLoadMw: round(mean(vs.map((v) => v.load)), 1),
    meanDispatchableMw: round(mean(vs.map((v) => v.dispatchable)), 1),
    meanUnavailableMw: round(mean(vs.map((v) => v.unavailable)), 1),
    meanWindSolarMw: round(mean(vs.map((v) => v.windSolar)), 1),
  };
}
