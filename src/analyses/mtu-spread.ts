import type { Series } from '../core/series.js';
import { DELIVERY_TIME_ZONE, type Interval } from '../core/time.js';
import {
  HOUR_MS,
  MTU_SWITCH,
  buildResult,
  mean,
  monthOf,
  round,
  stdDev,
  toPeriods,
  type AnalysisResult,
  type Period,
} from './common.js';

export interface MtuSpreadInput {
  area: string;
  price: Series[];
}

export type MtuPhase = 'before' | 'after';

export interface MtuSpreadRow {
  area: string;
  /** CET month `YYYY-MM`, or `all` for the whole phase. */
  month: string;
  /** Before or after the switch to the 15-minute market time unit (delivery from 2025-10-01). */
  phase: MtuPhase;
  /** Period lengths seen, in minutes, such as `60` or `15`. */
  periodMinutes: string;
  periods: number;
  meanPrice: number | null;
  /** Standard deviation of the period prices (population, each period weighted equally). */
  stdPrice: number | null;
  /** Mean absolute change from one period to the next (adjacent periods only). */
  meanAbsStep: number | null;
  /** Mean absolute change between the means of adjacent, fully covered UTC hours. */
  meanAbsHourlyStep: number | null;
  /** Mean of (max − min) of the prices inside an hour, over hours with more than one period; `null` with one per hour. */
  meanIntraHourSpread: number | null;
  maxIntraHourSpread: number | null;
}

export interface MtuSpreadData {
  switchAt: string;
  rows: MtuSpreadRow[];
}

/**
 * Intra-hour price spread and volatility of day-ahead prices before and after the 15-minute MTU (design §10,
 * analysis 2). Statistics are per CET month and phase, plus one row per phase over the whole range.
 */
export function mtuSpread(zones: readonly MtuSpreadInput[], options: { range?: Interval } = {}): AnalysisResult<MtuSpreadData> {
  const notes: string[] = [];
  const used: Series[] = [];
  const rows: MtuSpreadRow[] = [];
  for (const zone of zones) {
    if (zone.price.length === 0) {
      notes.push(`No day-ahead prices for ${zone.area}; the zone is left out.`);
      continue;
    }
    used.push(...zone.price);
    const periods = toPeriods(zone.price);
    const groups = new Map<string, Period[]>();
    for (const p of periods) {
      const phase: MtuPhase = p.start < MTU_SWITCH ? 'before' : 'after';
      for (const key of [`${monthOf(p.start, DELIVERY_TIME_ZONE)}|${phase}`, `all|${phase}`]) {
        const list = groups.get(key) ?? [];
        list.push(p);
        groups.set(key, list);
      }
    }
    const keys = [...groups.keys()].sort((a, b) => {
      const [ma, pa] = a.split('|') as [string, string];
      const [mb, pb] = b.split('|') as [string, string];
      if ((ma === 'all') !== (mb === 'all')) return ma === 'all' ? 1 : -1;
      return ma < mb ? -1 : ma > mb ? 1 : pa === pb ? 0 : pa === 'before' ? -1 : 1;
    });
    for (const key of keys) {
      const [month, phase] = key.split('|') as [string, MtuPhase];
      rows.push({ area: zone.area, month, phase, ...stats(groups.get(key) as Period[]) });
    }
  }
  return buildResult('mtu-spread', { switchAt: new Date(MTU_SWITCH).toISOString() }, used, notes, {
    switchAt: new Date(MTU_SWITCH).toISOString(),
    rows,
  }, options);
}

function stats(periods: readonly Period[]): Omit<MtuSpreadRow, 'area' | 'month' | 'phase'> {
  const values = periods.map((p) => p.v);
  const minutes = [...new Set(periods.map((p) => Math.round((p.end - p.start) / 60_000)))].sort((a, b) => b - a);
  const steps: number[] = [];
  for (let i = 1; i < periods.length; i++) {
    const prev = periods[i - 1] as Period;
    const cur = periods[i] as Period;
    if (prev.end === cur.start) steps.push(Math.abs(cur.v - prev.v));
  }
  // Hours: group sub-hourly periods by UTC hour; a period of an hour or more is one hour of its own.
  const byHour = new Map<number, Period[]>();
  for (const p of periods) {
    if (p.end - p.start > HOUR_MS) continue;
    const h = Math.floor(p.start / HOUR_MS) * HOUR_MS;
    if (p.end > h + HOUR_MS) continue;
    const list = byHour.get(h) ?? [];
    list.push(p);
    byHour.set(h, list);
  }
  const hourMeans: [number, number][] = [];
  const spreads: number[] = [];
  for (const [h, list] of [...byHour].sort((a, b) => a[0] - b[0])) {
    const covered = list.reduce((s, p) => s + (p.end - p.start), 0);
    if (covered !== HOUR_MS) continue;
    hourMeans.push([h, list.reduce((s, p) => s + p.v * (p.end - p.start), 0) / HOUR_MS]);
    if (list.length > 1) {
      const vs = list.map((p) => p.v);
      spreads.push(Math.max(...vs) - Math.min(...vs));
    }
  }
  const hourlySteps: number[] = [];
  for (let i = 1; i < hourMeans.length; i++) {
    const [h0, v0] = hourMeans[i - 1] as [number, number];
    const [h1, v1] = hourMeans[i] as [number, number];
    if (h1 - h0 === HOUR_MS) hourlySteps.push(Math.abs(v1 - v0));
  }
  return {
    periodMinutes: minutes.join(','),
    periods: periods.length,
    meanPrice: round(mean(values), 2),
    stdPrice: round(stdDev(values), 2),
    meanAbsStep: round(mean(steps), 2),
    meanAbsHourlyStep: round(mean(hourlySteps), 2),
    meanIntraHourSpread: round(mean(spreads), 2),
    maxIntraHourSpread: spreads.length > 0 ? round(Math.max(...spreads), 2) : null,
  };
}
