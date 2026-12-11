/**
 * Turns loaded series into chart data. Every value is a period `[t, end)` with its real length, so mixed resolutions
 * (PT60M before the switch to PT15M, half-hours in GB, seconds for frequency) and DST days are handled the same way:
 * no step assumes 24 hours a day or one fixed resolution.
 */
import { addResolution, type Interval } from '../../../src/core/time.js';
import { isResolution } from '../../../src/core/resolution.js';
import type { ParsedSeries, SeriesMeta } from './parse.js';
import { psrStyle } from './labels.js';
import { DELIVERY_TIME_ZONE, HOUR_MS, cetHour, deliveryDayHours } from './time.js';
import { deliveryDayOf } from '../../../src/core/time.js';

export interface Period {
  t: number;
  end: number;
  v: number | null;
}

/** End of the period that starts at `t`. Calendar resolutions follow the CET calendar. */
export function periodEnd(t: number, resolution: string): number {
  if (!isResolution(resolution)) return t + HOUR_MS;
  return addResolution(t, resolution, 1, DELIVERY_TIME_ZONE);
}

/** The series fields that identify one logical series, whatever its resolution. */
export function logicalKey(meta: Pick<SeriesMeta, 'source' | 'metric' | 'area' | 'areaTo' | 'psrType'>): string {
  return [meta.source, meta.metric, meta.area, meta.areaTo ?? '', meta.psrType ?? ''].join('|');
}

/** Groups loaded series by `logicalKey`, so the resolution segments of one series end up together. */
export function groupByLogicalKey(series: readonly ParsedSeries[]): Map<string, ParsedSeries[]> {
  const groups = new Map<string, ParsedSeries[]>();
  for (const s of series) {
    const k = logicalKey(s.meta);
    const list = groups.get(k);
    if (list === undefined) groups.set(k, [s]);
    else list.push(s);
  }
  return groups;
}

/**
 * Joins the resolution segments of one series (e.g. PT60M up to 30 Sep, PT15M from 1 Oct) into one sorted list of
 * periods. Where segments overlap, the finer one wins: periods are taken finest first, and a coarser period that
 * overlaps one already taken is dropped.
 */
export function mergeSegments(segments: readonly ParsedSeries[]): Period[] {
  const all: Period[] = [];
  for (const s of segments) {
    for (let i = 0; i < s.times.length; i++) {
      const t = s.times[i]!;
      all.push({ t, end: periodEnd(t, s.meta.resolution), v: s.values[i] ?? null });
    }
  }
  // Finest first; within one length, by time.
  all.sort((a, b) => a.end - a.t - (b.end - b.t) || a.t - b.t);
  const taken: Period[] = [];
  for (const p of all) {
    if (!overlapsAny(taken, p)) insertSorted(taken, p);
  }
  return taken;
}

/** Index of the first period in the sorted list that starts at or after `t`. */
function lowerBound(sorted: readonly Period[], t: number): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]!.t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Whether `p` overlaps a period of the sorted, non-overlapping list. */
function overlapsAny(sorted: readonly Period[], p: Period): boolean {
  const i = lowerBound(sorted, p.t);
  if (i < sorted.length && sorted[i]!.t < p.end) return true;
  return i > 0 && sorted[i - 1]!.end > p.t;
}

function insertSorted(sorted: Period[], p: Period): void {
  const i = lowerBound(sorted, p.t);
  if (i === sorted.length) sorted.push(p);
  else sorted.splice(i, 0, p);
}

/** The periods that overlap `range`. */
export function clip(periods: readonly Period[], range: Interval): Period[] {
  return periods.filter((p) => p.t < range.end && p.end > range.start);
}

/** A chart point: `[x, value, start of the period the value belongs to]`. */
export type StepPoint = [number, number | null, number];

/**
 * Points for a step line drawn with ECharts `step: 'end'` (each value held until the next point). Every period
 * contributes its start; where a period ends without the next one starting, a closing point at its end and a `null`
 * follow, so the last period is drawn to its end and a gap shows as a gap. The third field is the period start,
 * for tooltips.
 */
export function stepPoints(periods: readonly Period[]): StepPoint[] {
  const out: StepPoint[] = [];
  for (let i = 0; i < periods.length; i++) {
    const p = periods[i]!;
    out.push([p.t, p.v, p.t]);
    const next = periods[i + 1];
    if (next === undefined || next.t > p.end) {
      if (p.v !== null) out.push([p.end, p.v, p.t]);
      if (next !== undefined) out.push([p.end, null, p.end]);
    }
  }
  return out;
}

/** The value of the period that holds `t`, or `null`. `periods` must be sorted and non-overlapping. */
export function valueAt(periods: readonly Period[], t: number): number | null {
  let lo = 0;
  let hi = periods.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const p = periods[mid]!;
    if (t < p.t) hi = mid - 1;
    else if (t >= p.end) lo = mid + 1;
    else return p.v;
  }
  return null;
}

/** Mean weighted by period length, over periods with a value; `null` when there is none. */
export function weightedMean(periods: readonly Period[]): number | null {
  let sum = 0;
  let w = 0;
  for (const p of periods) {
    if (p.v === null) continue;
    const d = p.end - p.t;
    sum += p.v * d;
    w += d;
  }
  return w > 0 ? sum / w : null;
}

/**
 * Energy in MWh of a power series in MW (sum of value times period length in hours). With `range`, a period that
 * straddles its edge counts only the part inside it.
 */
export function energyMWh(periods: readonly Period[], range?: Interval): number {
  let e = 0;
  for (const p of periods) {
    if (p.v === null) continue;
    const start = range === undefined ? p.t : Math.max(p.t, range.start);
    const end = range === undefined ? p.end : Math.min(p.end, range.end);
    if (end > start) e += (p.v * (end - start)) / HOUR_MS;
  }
  return e;
}

export function extremes(periods: readonly Period[]): { min: Period | null; max: Period | null } {
  let min: Period | null = null;
  let max: Period | null = null;
  for (const p of periods) {
    if (p.v === null) continue;
    if (min === null || p.v < (min.v as number)) min = p;
    if (max === null || p.v > (max.v as number)) max = p;
  }
  return { min, max };
}

/** Share of the time range covered by periods with a value, 0..1. */
export function coverage(periods: readonly Period[], range: Interval): number {
  const span = range.end - range.start;
  if (span <= 0) return 0;
  let covered = 0;
  for (const p of periods) {
    if (p.v === null) continue;
    covered += Math.max(0, Math.min(p.end, range.end) - Math.max(p.t, range.start));
  }
  return Math.min(1, covered / span);
}

export interface StackLayer {
  psrType: string;
  name: string;
  color: string;
  renewable: boolean;
  values: (number | null)[];
  energyMWh: number;
}

export interface Stack {
  /** Union of the period starts of all layers, sorted. */
  times: number[];
  layers: StackLayer[];
  /** End of the last period of any layer, so the chart can draw the last period at its own length. */
  end: number | null;
}

/**
 * Aligns the generation series of one zone and source for a stacked chart. Layers may have different resolutions;
 * each is held at its value for the whole period, on the union of all period starts. Layers come in a fixed order
 * (baseload at the bottom, solar on top).
 */
export function stackGeneration(byPsr: ReadonlyMap<string, readonly Period[]>, range?: Interval): Stack {
  const timeSet = new Set<number>();
  let end: number | null = null;
  for (const periods of byPsr.values()) {
    for (const p of periods) {
      timeSet.add(p.t);
      if (p.v !== null && (end === null || p.end > end)) end = p.end;
    }
  }
  const times = [...timeSet].sort((a, b) => a - b);
  const layers = [...byPsr.entries()]
    .map(([psrType, periods]) => {
      const style = psrStyle(psrType);
      return {
        psrType,
        name: style.name,
        color: style.color,
        renewable: style.renewable,
        order: style.order,
        values: times.map((t) => valueAt(periods, t)),
        energyMWh: energyMWh(periods, range),
      };
    })
    .filter((l) => l.values.some((v) => v !== null))
    .sort((a, b) => a.order - b.order || a.psrType.localeCompare(b.psrType))
    .map(({ order: _order, ...layer }) => layer);
  return { times, layers, end };
}

export interface HeatMap {
  /** Delivery days (rows), oldest first. */
  days: string[];
  /** `[hour 0-23, day index, value]` with `null` for an hour without data. */
  cells: [number, number, number | null][];
  min: number | null;
  max: number | null;
  /** Autumn DST days: CET hour 2 occurs twice and its cell shows the mean of both. */
  doubled: string[];
  /** Spring DST days: CET hour 2 does not exist and its cell stays empty. */
  skipped: string[];
}

/**
 * Price heat map: one row per CET delivery day, one column per CET clock hour. Sub-hourly prices are averaged into
 * their hour (weighted by length); on the 25-hour day the two 02:00 hours share one cell.
 */
export function priceHeatMap(periods: readonly Period[], days: readonly string[]): HeatMap {
  const index = new Map(days.map((d, i) => [d, i]));
  const sum = new Float64Array(days.length * 24);
  const weight = new Float64Array(days.length * 24);
  for (const p of periods) {
    if (p.v === null) continue;
    // Split periods longer than an hour (P1D, PT60M across an offset change is still one hour) into hours.
    for (let t = p.t; t < p.end; t += HOUR_MS) {
      const end = Math.min(p.end, t + HOUR_MS);
      const row = index.get(deliveryDayOf(t).date);
      if (row === undefined) continue;
      const cell = row * 24 + cetHour(t);
      sum[cell]! += p.v * (end - t);
      weight[cell]! += end - t;
    }
  }
  const cells: [number, number, number | null][] = [];
  let min: number | null = null;
  let max: number | null = null;
  for (let row = 0; row < days.length; row++) {
    for (let h = 0; h < 24; h++) {
      const w = weight[row * 24 + h]!;
      const v = w > 0 ? sum[row * 24 + h]! / w : null;
      if (v !== null) {
        min = min === null ? v : Math.min(min, v);
        max = max === null ? v : Math.max(max, v);
      }
      cells.push([h, row, v]);
    }
  }
  const hasData = (row: number): boolean => {
    for (let h = 0; h < 24; h++) if (weight[row * 24 + h]! > 0) return true;
    return false;
  };
  const doubled = days.filter((d, i) => deliveryDayHours(d) === 25 && hasData(i));
  const skipped = days.filter((d, i) => deliveryDayHours(d) === 23 && hasData(i));
  return { days: [...days], cells, min, max, doubled, skipped };
}

export interface Histogram {
  /** Bin width in the series' unit. */
  width: number;
  bins: { from: number; to: number; count: number }[];
  total: number;
  mean: number | null;
  min: number | null;
  max: number | null;
}

/**
 * Histogram of the values (e.g. frequency samples). Bins are `width` wide and aligned to multiples of `width`; when
 * that would give more than `maxBins`, the width grows.
 */
export function histogram(values: Iterable<number | null>, width = 0.01, maxBins = 60): Histogram {
  const xs: number[] = [];
  for (const v of values) if (v !== null && Number.isFinite(v)) xs.push(v);
  if (xs.length === 0) return { width, bins: [], total: 0, mean: null, min: null, max: null };
  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  for (const x of xs) {
    if (x < min) min = x;
    if (x > max) max = x;
    sum += x;
  }
  let w = width;
  const binsFor = (bw: number): number => Math.floor(round(max / bw)) - Math.floor(round(min / bw)) + 1;
  while (binsFor(w) > maxBins) w *= 2;
  const first = Math.floor(round(min / w));
  const n = binsFor(w);
  const counts = new Array<number>(n).fill(0);
  for (const x of xs) {
    const i = Math.min(n - 1, Math.max(0, Math.floor(round(x / w)) - first));
    counts[i]!++;
  }
  return {
    width: w,
    bins: counts.map((count, i) => ({ from: round((first + i) * w), to: round((first + i + 1) * w), count })),
    total: xs.length,
    mean: sum / xs.length,
    min,
    max,
  };
}

/** Rounds away float noise (49.99/0.01 = 4998.999...). */
function round(x: number): number {
  return Math.round(x * 1e9) / 1e9;
}

export interface FlowLine {
  neighbour: string;
  source: string;
  /** Flow from the selected zone to the neighbour in MW: positive is export, negative import. */
  periods: Period[];
  meanMw: number | null;
  exportMWh: number;
  importMWh: number;
  /** True when the series was published the other way round and was negated. */
  reversed: boolean;
}

/**
 * Cross-border flows of `zone`, one line per neighbour, oriented away from `zone`. A series `X -> zone` is negated
 * when no `zone -> X` series exists. With several sources for one border, the one covering more of the range wins.
 */
export function flowLines(zone: string, groups: ReadonlyMap<string, readonly ParsedSeries[]>, range: Interval): FlowLine[] {
  const best = new Map<string, FlowLine>();
  for (const segments of groups.values()) {
    const meta = segments[0]?.meta;
    if (meta === undefined || meta.metric !== 'flow.physical' || meta.areaTo === undefined) continue;
    let neighbour: string;
    let reversed: boolean;
    if (meta.area === zone) {
      neighbour = meta.areaTo;
      reversed = false;
    } else if (meta.areaTo === zone) {
      neighbour = meta.area;
      reversed = true;
    } else {
      continue;
    }
    let periods = clip(mergeSegments(segments), range);
    if (reversed) periods = periods.map((p) => ({ ...p, v: p.v === null ? null : -p.v }));
    let exportMWh = 0;
    let importMWh = 0;
    for (const p of periods) {
      if (p.v === null) continue;
      const e = (p.v * (p.end - p.t)) / HOUR_MS;
      if (e > 0) exportMWh += e;
      else importMWh -= e;
    }
    const line: FlowLine = { neighbour, source: meta.source, periods, meanMw: weightedMean(periods), exportMWh, importMWh, reversed };
    const current = best.get(neighbour);
    if (current === undefined || better(line, current, range)) best.set(neighbour, line);
  }
  return [...best.values()].filter((l) => l.meanMw !== null).sort((a, b) => a.neighbour.localeCompare(b.neighbour));
}

function better(a: FlowLine, b: FlowLine, range: Interval): boolean {
  if (a.reversed !== b.reversed) return !a.reversed;
  const ca = coverage(a.periods, range);
  const cb = coverage(b.periods, range);
  if (ca !== cb) return ca > cb;
  return a.source < b.source;
}

/**
 * Picks the source to show for one metric of one zone: the one whose series cover more of `range`, then by name.
 * `preferred` wins when it has data at all.
 */
export function pickSource(metas: readonly SeriesMeta[], range: Interval, preferred?: string): string | undefined {
  const score = new Map<string, number>();
  for (const m of metas) {
    const overlap = Math.max(0, Math.min(periodEnd(m.last, m.resolution), range.end) - Math.max(m.first, range.start));
    score.set(m.source, (score.get(m.source) ?? 0) + overlap);
  }
  if (preferred !== undefined && (score.get(preferred) ?? 0) > 0) return preferred;
  const ranked = [...score.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return ranked[0]?.[0];
}
