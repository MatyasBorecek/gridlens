/**
 * Builds everything one dashboard view shows (a zone and a period of delivery days) from a loaded export. Pure data:
 * no DOM, no charts, so it is tested without a browser.
 */
import { getZone, syncAreaAt } from '../../../src/core/zones.js';
import type { Interval } from '../../../src/core/time.js';
import type { Dataset } from './load.js';
import type { ParsedSeries, SeriesMeta } from './parse.js';
import {
  clip,
  coverage,
  extremes,
  flowLines,
  groupByLogicalKey,
  histogram,
  logicalKey,
  mergeSegments,
  periodEnd,
  pickSource,
  priceHeatMap,
  stackGeneration,
  weightedMean,
  type FlowLine,
  type HeatMap,
  type Histogram,
  type Period,
  type Stack,
} from './prepare.js';
import { HOUR_MS, deliveryDaysBetween, periodInterval } from './time.js';

export interface PeriodChoice {
  from: string;
  to: string;
}

/** Zones that have at least one visible series of their own (flows count for both ends). */
export function zonesWithData(series: readonly SeriesMeta[]): string[] {
  const zones = new Set<string>();
  for (const s of series) {
    if (getZone(s.area) !== undefined) zones.add(s.area);
    if (s.areaTo !== undefined && getZone(s.areaTo) !== undefined) zones.add(s.areaTo);
  }
  return [...zones].sort();
}

/** Delivery days covered by any visible series. */
export function availableDays(series: readonly SeriesMeta[]): string[] {
  if (series.length === 0) return [];
  let first = Infinity;
  let last = -Infinity;
  for (const s of series) {
    first = Math.min(first, s.first);
    last = Math.max(last, s.last);
  }
  return deliveryDaysBetween(first, last);
}

/**
 * Default period: up to `days` delivery days ending on the last well-covered day. A last day with less than 12 hours
 * of data (an export that ends at UTC midnight reaches one hour into the next CET day) is left out.
 */
export function defaultPeriod(series: readonly SeriesMeta[], days = 3): PeriodChoice | undefined {
  const all = availableDays(series);
  if (all.length === 0) return undefined;
  const last = Math.max(...series.map((s) => s.last));
  const lastFull = deliveryDaysBetween(last - 12 * HOUR_MS, last - 12 * HOUR_MS)[0] ?? all[all.length - 1]!;
  const endIndex = Math.max(0, all.indexOf(lastFull) >= 0 ? all.indexOf(lastFull) : all.length - 1);
  return { from: all[Math.max(0, endIndex - days + 1)]!, to: all[endIndex]! };
}

/** Default zone: the one with the most visible series. */
export function defaultZone(series: readonly SeriesMeta[]): string | undefined {
  const counts = new Map<string, number>();
  for (const s of series) if (getZone(s.area) !== undefined) counts.set(s.area, (counts.get(s.area) ?? 0) + 1);
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0];
}

function overlaps(meta: SeriesMeta, range: Interval): boolean {
  return meta.first < range.end && periodEnd(meta.last, meta.resolution) > range.start;
}

/** One line of the coverage table. */
export interface CoverageRow {
  meta: SeriesMeta;
  /** Resolutions of all segments of the series, e.g. `PT60M, PT15M`. */
  resolutions: string[];
  points: number;
  coverage: number;
  shown: boolean;
}

export interface PriceSummary {
  source: string;
  unit: string;
  periods: Period[];
  mean: number | null;
  min: Period | null;
  max: Period | null;
  heat: HeatMap;
  resolutions: string[];
}

export interface LoadSummary {
  source: string;
  unit: string;
  actual: Period[];
  forecast: Period[];
  forecastSource: string | undefined;
  mean: number | null;
  peak: Period | null;
}

export interface GenerationSummary {
  source: string;
  sources: string[];
  stack: Stack;
  totalMWh: number;
  renewableMWh: number;
}

export interface FlowSummary {
  lines: FlowLine[];
  /** Net position (sum of all borders): positive is net export. */
  net: Period[];
  exportMWh: number;
  importMWh: number;
}

export interface FrequencySummary {
  area: string;
  source: string;
  histogram: Histogram;
  start: number;
  end: number;
}

export interface View {
  zone: string;
  range: Interval;
  days: string[];
  price?: PriceSummary;
  load?: LoadSummary;
  generation?: GenerationSummary;
  flows?: FlowSummary;
  frequency?: FrequencySummary;
  /** Average day-ahead price of every zone over the period, for the tile map. */
  zonePrices: Map<string, number>;
  coverage: CoverageRow[];
  /** Every series the view draws: the attribution footer lists their licences. */
  shown: SeriesMeta[];
  /** Series whose file could not be read. */
  failed: { meta: SeriesMeta; error: Error }[];
}

export interface ViewOptions {
  generationSource?: string;
}

/** Loads the series a view needs and prepares them. */
export async function buildView(dataset: Dataset, zone: string, period: PeriodChoice, options: ViewOptions = {}): Promise<View> {
  const range = periodInterval(period.from, period.to);
  const days = deliveryDaysBetween(range.start, range.end - 1);
  const visible = dataset.visible.filter((m) => overlaps(m, range));
  const zoneInfo = getZone(zone);
  const syncArea = zoneInfo === undefined ? undefined : syncAreaAt(zoneInfo, range.start);

  const ofZone = visible.filter((m) => m.area === zone || m.areaTo === zone);
  const frequencyMetas = visible.filter((m) => m.metric === 'frequency' && syncArea !== undefined && m.area === syncArea);
  const priceMetas = visible.filter((m) => m.metric === 'price.dayAhead' && getZone(m.area) !== undefined);

  const wanted = new Set<SeriesMeta>([...ofZone, ...frequencyMetas, ...priceMetas]);
  const { loaded, failed } = await dataset.seriesMany([...wanted]);
  const shown = new Set<SeriesMeta>();
  const show = (series: readonly ParsedSeries[]): void => {
    for (const s of series) shown.add(s.meta);
  };

  const byMetric = (metric: string, area = zone): ParsedSeries[] => loaded.filter((s) => s.meta.metric === metric && s.meta.area === area && s.meta.areaTo === undefined);
  const segmentsOf = (series: readonly ParsedSeries[], source: string, psrType?: string): ParsedSeries[] =>
    series.filter((s) => s.meta.source === source && (psrType === undefined || s.meta.psrType === psrType));

  const view: View = { zone, range, days, zonePrices: new Map(), coverage: [], shown: [], failed };

  // Prices of every zone (tile map) and of the selected zone (charts).
  const priceGroups = groupByLogicalKey(loaded.filter((s) => s.meta.metric === 'price.dayAhead'));
  const priceByZone = new Map<string, ParsedSeries[][]>();
  for (const segments of priceGroups.values()) {
    const area = segments[0]!.meta.area;
    priceByZone.set(area, [...(priceByZone.get(area) ?? []), segments]);
  }
  for (const [area, groups] of priceByZone) {
    const source = pickSource(groups.flat().map((s) => s.meta), range);
    const segments = groups.find((g) => g[0]!.meta.source === source);
    if (segments === undefined) continue;
    const periods = clip(mergeSegments(segments), range);
    const mean = weightedMean(periods);
    if (mean !== null) {
      view.zonePrices.set(area, mean);
      show(segments);
    }
    if (area === zone) {
      const ex = extremes(periods);
      view.price = {
        source: segments[0]!.meta.source,
        unit: segments[0]!.meta.unit,
        periods,
        mean,
        min: ex.min,
        max: ex.max,
        heat: priceHeatMap(periods, days),
        resolutions: resolutionsOf(segments, range),
      };
    }
  }

  // Load: actual plus the day-ahead forecast when there is one.
  const loadActual = byMetric('load.actual');
  const loadSource = pickSource(loadActual.map((s) => s.meta), range);
  if (loadSource !== undefined) {
    const segments = segmentsOf(loadActual, loadSource);
    const actual = clip(mergeSegments(segments), range);
    const forecastAll = byMetric('load.forecastDayAhead');
    const forecastSource = pickSource(forecastAll.map((s) => s.meta), range, loadSource);
    const forecastSegments = forecastSource === undefined ? [] : segmentsOf(forecastAll, forecastSource);
    const forecast = clip(mergeSegments(forecastSegments), range);
    if (weightedMean(actual) !== null || weightedMean(forecast) !== null) {
      view.load = {
        source: loadSource,
        unit: segments[0]!.meta.unit,
        actual,
        forecast,
        forecastSource: forecast.length > 0 ? forecastSource : undefined,
        mean: weightedMean(actual),
        peak: extremes(actual).max,
      };
      show(segments);
      if (forecast.length > 0) show(forecastSegments);
    }
  }

  // Generation by production type, from one source (sources do not add up).
  const generation = byMetric('generation.actual').filter((s) => s.meta.psrType !== undefined);
  const genSources = [...new Set(generation.map((s) => s.meta.source))].sort();
  const genSource = pickSource(generation.map((s) => s.meta), range, options.generationSource);
  if (genSource !== undefined) {
    const segments = segmentsOf(generation, genSource);
    const byPsr = new Map<string, Period[]>();
    for (const group of groupByLogicalKey(segments).values()) {
      byPsr.set(group[0]!.meta.psrType!, clip(mergeSegments(group), range));
    }
    const stack = stackGeneration(byPsr, range);
    if (stack.layers.length > 0) {
      let total = 0;
      let renewable = 0;
      for (const layer of stack.layers) {
        // Pumped storage and other storage can be negative (pumping); count only production.
        const e = Math.max(0, layer.energyMWh);
        total += e;
        if (layer.renewable) renewable += e;
      }
      view.generation = { source: genSource, sources: genSources, stack, totalMWh: total, renewableMWh: renewable };
      show(segments.filter((s) => stack.layers.some((l) => l.psrType === s.meta.psrType)));
    }
  }

  // Cross-border flows.
  const flowGroups = groupByLogicalKey(loaded.filter((s) => s.meta.metric === 'flow.physical'));
  const lines = flowLines(zone, flowGroups, range);
  if (lines.length > 0) {
    let exportMWh = 0;
    let importMWh = 0;
    for (const l of lines) {
      exportMWh += l.exportMWh;
      importMWh += l.importMWh;
      for (const segments of flowGroups.values()) {
        const m = segments[0]!.meta;
        if (m.source === l.source && ((m.area === zone && m.areaTo === l.neighbour) || (m.area === l.neighbour && m.areaTo === zone))) {
          show(segments);
        }
      }
    }
    view.flows = { lines, net: netPosition(lines), exportMWh, importMWh };
  }

  // Frequency of the zone's synchronous area.
  const freq = loaded.filter((s) => s.meta.metric === 'frequency' && s.meta.area === syncArea);
  const freqSource = pickSource(freq.map((s) => s.meta), range);
  if (freqSource !== undefined && syncArea !== undefined) {
    const segments = segmentsOf(freq, freqSource);
    const periods = clip(mergeSegments(segments), range);
    const h = histogram(periods.map((p) => p.v));
    if (h.total > 0) {
      view.frequency = { area: syncArea, source: freqSource, histogram: h, start: periods[0]!.t, end: periods[periods.length - 1]!.end };
      show(segments);
    }
  }

  // Coverage of every series that belongs to the zone (and its frequency), shown or not.
  const zoneSeries = loaded.filter((s) => s.meta.area === zone || s.meta.areaTo === zone || frequencyMetas.some((m) => m.key === s.meta.key));
  for (const segments of groupByLogicalKey(zoneSeries).values()) {
    const periods = clip(mergeSegments(segments), range);
    view.coverage.push({
      meta: segments[0]!.meta,
      resolutions: resolutionsOf(segments, range),
      points: periods.filter((p) => p.v !== null).length,
      coverage: coverage(periods, range),
      shown: segments.some((s) => shown.has(s.meta)),
    });
  }
  view.coverage.sort((a, b) => a.meta.metric.localeCompare(b.meta.metric) || logicalKey(a.meta).localeCompare(logicalKey(b.meta)));
  view.shown = [...shown];
  return view;
}

/** Resolutions of the segments that have data in `range`, oldest first. */
function resolutionsOf(segments: readonly ParsedSeries[], range: Interval): string[] {
  return segments
    .filter((s) => s.times.some((t) => t >= range.start && t < range.end))
    .sort((a, b) => (a.times[0] ?? 0) - (b.times[0] ?? 0))
    .map((s) => s.meta.resolution)
    .filter((r, i, all) => all.indexOf(r) === i);
}

/**
 * Sum of all border flows at every period start of any border. A border without a value at a time counts as missing,
 * and so does the sum: a partial sum would look like a real change of the net position.
 */
export function netPosition(lines: readonly FlowLine[]): Period[] {
  const starts = new Set<number>();
  for (const l of lines) for (const p of l.periods) starts.add(p.t);
  const times = [...starts].sort((a, b) => a - b);
  const out: Period[] = [];
  for (let i = 0; i < times.length; i++) {
    const t = times[i]!;
    let sum = 0;
    let complete = true;
    for (const l of lines) {
      const p = periodAt(l.periods, t);
      if (p === undefined || p.v === null) {
        complete = false;
        break;
      }
      sum += p.v;
    }
    const end = times[i + 1] ?? Math.min(...lines.map((l) => periodAt(l.periods, t)?.end ?? t + HOUR_MS));
    out.push({ t, end, v: complete ? sum : null });
  }
  return out;
}

function periodAt(periods: readonly Period[], t: number): Period | undefined {
  let lo = 0;
  let hi = periods.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const p = periods[mid]!;
    if (t < p.t) hi = mid - 1;
    else if (t >= p.end) lo = mid + 1;
    else return p;
  }
  return undefined;
}

