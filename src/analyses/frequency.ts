import type { Series } from '../core/series.js';
import type { Interval } from '../core/time.js';
import { HOUR_MS, buildResult, hours, round, toPeriods, type AnalysisResult, type Period } from './common.js';

/** Nominal frequency of the European synchronous areas, Hz. */
export const NOMINAL_HZ = 50;

/** Synchronous areas analysed when none is given. */
export const DEFAULT_FREQUENCY_AREAS = ['CE', 'NORDIC', 'GB'] as const;

export interface FrequencyOptions {
  /** Deviation bands in mHz; default 50 and 100. These are analysis parameters, not grid-code limits. */
  bandsMhz?: readonly number[];
  /** Histogram bin width in mHz; default 10. */
  binMhz?: number;
  range?: Interval;
}

export interface FrequencyAreaInput {
  area: string;
  series: Series[];
}

export interface FrequencyStats {
  area: string;
  periodSeconds: string;
  samples: number;
  coveredHours: number;
  meanHz: number | null;
  stdMhz: number | null;
  minHz: number | null;
  maxHz: number | null;
  /** Time-weighted percentiles of the frequency, Hz. */
  percentiles: { p1: number | null; p5: number | null; p50: number | null; p95: number | null; p99: number | null };
  /** Share of time with |f − 50 Hz| above each band, keyed by the band in mHz. */
  outside: Record<string, number | null>;
  /** Share of time per deviation bin; `fromMhz` is the lower edge of the bin. */
  histogram: { fromMhz: number; share: number }[];
  /**
   * Mean and mean absolute deviation per minute of the hour (UTC), from periods shorter than an hour, assigned to
   * the minute they start in. `null` when the data is hourly or coarser.
   */
  minuteProfile: { minute: number; meanMhz: number | null; meanAbsMhz: number | null }[] | null;
  /**
   * Mean absolute deviation in minutes 58, 59, 00 and 01 divided by that in the other minutes; above 1 means the
   * frequency deviates more around the hour boundary.
   */
  hourBoundaryRatio: number | null;
}

export interface FrequencyData {
  nominalHz: number;
  bandsMhz: number[];
  binMhz: number;
  areas: FrequencyStats[];
}

const BOUNDARY_MINUTES = new Set([58, 59, 0, 1]);

/**
 * Distribution of the grid frequency per synchronous area, the time outside deviation bands and the profile around
 * the hour boundary (design §10, analysis 4). All shares are time-weighted, so series of different resolutions
 * can be compared.
 */
export function frequencyAnalysis(
  areas: readonly FrequencyAreaInput[],
  options: FrequencyOptions = {},
): AnalysisResult<FrequencyData> {
  const bands = [...(options.bandsMhz ?? [50, 100])];
  const binMhz = options.binMhz ?? 10;
  const notes: string[] = [];
  const used: Series[] = [];
  const out: FrequencyStats[] = [];
  for (const a of areas) {
    if (a.series.length === 0) {
      notes.push(`No frequency data for ${a.area}; the area is left out.`);
      continue;
    }
    used.push(...a.series);
    out.push(areaStats(a.area, toPeriods(a.series), bands, binMhz));
  }
  return buildResult(
    'frequency',
    { nominalHz: NOMINAL_HZ, bandsMhz: bands.join(','), binMhz },
    used,
    notes,
    { nominalHz: NOMINAL_HZ, bandsMhz: bands, binMhz, areas: out },
    options.range !== undefined ? { range: options.range } : {},
  );
}

function areaStats(area: string, periods: readonly Period[], bands: readonly number[], binMhz: number): FrequencyStats {
  let total = 0;
  let sum = 0;
  let min = Infinity;
  let max = -Infinity;
  const outside = bands.map(() => 0);
  const bins = new Map<number, number>();
  const minuteSum = new Array<number>(60).fill(0);
  const minuteAbs = new Array<number>(60).fill(0);
  const minuteMs = new Array<number>(60).fill(0);
  let subHourly = false;
  const seconds = new Set<number>();
  for (const p of periods) {
    const ms = p.end - p.start;
    seconds.add(Math.round(ms / 1000));
    total += ms;
    sum += p.v * ms;
    min = Math.min(min, p.v);
    max = Math.max(max, p.v);
    const devMhz = (p.v - NOMINAL_HZ) * 1000;
    bands.forEach((b, i) => {
      if (Math.abs(devMhz) > b + 1e-9) outside[i] = (outside[i] as number) + ms;
    });
    const bin = Math.floor(round(devMhz / binMhz, 9) as number) * binMhz;
    bins.set(bin, (bins.get(bin) ?? 0) + ms);
    if (ms < HOUR_MS) {
      subHourly = true;
      const minute = new Date(p.start).getUTCMinutes();
      minuteSum[minute] = (minuteSum[minute] as number) + devMhz * ms;
      minuteAbs[minute] = (minuteAbs[minute] as number) + Math.abs(devMhz) * ms;
      minuteMs[minute] = (minuteMs[minute] as number) + ms;
    }
  }
  const m = total > 0 ? sum / total : null;
  let variance = 0;
  for (const p of periods) variance += ((p.v - (m as number)) * 1000) ** 2 * (p.end - p.start);
  const sorted = [...periods].sort((x, y) => x.v - y.v);
  const pct = (q: number): number | null => {
    if (total === 0) return null;
    const target = q * total;
    let acc = 0;
    for (const p of sorted) {
      acc += p.end - p.start;
      if (acc >= target) return round(p.v, 4);
    }
    return round((sorted[sorted.length - 1] as Period).v, 4);
  };
  const boundary = { abs: 0, ms: 0 };
  const other = { abs: 0, ms: 0 };
  for (let minute = 0; minute < 60; minute++) {
    const target = BOUNDARY_MINUTES.has(minute) ? boundary : other;
    target.abs += minuteAbs[minute] as number;
    target.ms += minuteMs[minute] as number;
  }
  const boundaryMean = boundary.ms > 0 ? boundary.abs / boundary.ms : undefined;
  const otherMean = other.ms > 0 ? other.abs / other.ms : undefined;
  return {
    area,
    periodSeconds: [...seconds].sort((x, y) => x - y).join(','),
    samples: periods.length,
    coveredHours: hours(total),
    meanHz: round(m, 5),
    stdMhz: total > 0 ? round(Math.sqrt(variance / total), 2) : null,
    minHz: total > 0 ? round(min, 4) : null,
    maxHz: total > 0 ? round(max, 4) : null,
    percentiles: { p1: pct(0.01), p5: pct(0.05), p50: pct(0.5), p95: pct(0.95), p99: pct(0.99) },
    outside: Object.fromEntries(bands.map((b, i) => [String(b), total > 0 ? round((outside[i] as number) / total, 6) : null])),
    histogram: [...bins]
      .sort((x, y) => x[0] - y[0])
      .map(([fromMhz, ms]) => ({ fromMhz, share: round(ms / total, 6) as number })),
    minuteProfile: subHourly
      ? minuteMs.map((ms, minute) => ({
          minute,
          meanMhz: ms > 0 ? round((minuteSum[minute] as number) / ms, 2) : null,
          meanAbsMhz: ms > 0 ? round((minuteAbs[minute] as number) / ms, 2) : null,
        }))
      : null,
    hourBoundaryRatio:
      boundaryMean !== undefined && otherMean !== undefined && otherMean > 0 ? round(boundaryMean / otherMean, 4) : null,
  };
}
