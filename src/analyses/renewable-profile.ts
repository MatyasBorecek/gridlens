import type { Series } from '../core/series.js';
import { zonedParts, type Interval } from '../core/time.js';
import {
  WIND_SOLAR_PSR_TYPES,
  buildResult,
  correlation,
  hourlyMeans,
  mean,
  round,
  toPeriods,
  type AnalysisResult,
} from './common.js';

/** Default lower edges of the wind and solar share buckets (share of load, 0..1). */
export const DEFAULT_SHARE_BUCKETS = [0, 0.2, 0.4, 0.6, 0.8] as const;

export interface RenewableProfileInput {
  area: string;
  /** IANA time zone for the hour of day (the zone's own time zone). */
  timeZone: string;
  price: Series[];
  windSolar: Partial<Record<(typeof WIND_SOLAR_PSR_TYPES)[number], Series[]>>;
  load: Series[];
}

export interface RenewableBucket {
  /** Lower edge (inclusive) and upper edge (exclusive, `null` for the last bucket) of the share. */
  from: number;
  to: number | null;
  hours: number;
  meanPrice: number | null;
  /** Mean price per local hour of day 0..23; `null` where the bucket has no hour. */
  byHour: (number | null)[];
  /** Hours per local hour of day. */
  hoursByHour: number[];
}

export interface RenewableProfileData {
  area: string;
  timeZone: string;
  unit: string;
  hours: number;
  meanShare: number | null;
  /** Pearson correlation of the hourly wind and solar share and the hourly price. */
  correlation: number | null;
  buckets: RenewableBucket[];
}

/**
 * The daily price profile by wind and solar share of load (design §10, analysis 5). Per UTC hour with complete data
 * it takes the mean price, the wind and solar generation (B16 + B18 + B19) and the load, sorts the hour into a share
 * bucket and into its local hour of day in the zone's time zone.
 */
export function renewableProfile(
  input: RenewableProfileInput,
  options: { buckets?: readonly number[]; range?: Interval } = {},
): AnalysisResult<RenewableProfileData> {
  const edges = [...(options.buckets ?? DEFAULT_SHARE_BUCKETS)].sort((a, b) => a - b);
  const notes: string[] = [];
  const used: Series[] = [...input.price, ...input.load];
  const price = hourlyMeans(toPeriods(input.price));
  const load = hourlyMeans(toPeriods(input.load));
  const gen: Map<number, number>[] = [];
  const missing: string[] = [];
  for (const psr of WIND_SOLAR_PSR_TYPES) {
    const series = input.windSolar[psr] ?? [];
    if (series.length === 0) missing.push(psr);
    else {
      used.push(...series);
      gen.push(hourlyMeans(toPeriods(series)));
    }
  }
  if (gen.length === 0) notes.push(`No wind or solar generation for ${input.area}; no shares.`);
  else if (missing.length > 0) notes.push(`No generation of type ${missing.join(', ')} for ${input.area}; counted as zero.`);
  if (input.load.length === 0) notes.push(`No actual load for ${input.area}; no shares.`);

  const buckets = edges.map((from, i) => ({
    from,
    to: edges[i + 1] ?? null,
    sum: new Array<number>(24).fill(0),
    count: new Array<number>(24).fill(0),
  }));
  const shares: number[] = [];
  const prices: number[] = [];
  let skipped = 0;
  for (const [h, p] of price) {
    if (gen.length === 0) break;
    const l = load.get(h);
    let g = 0;
    let complete = l !== undefined && l > 0;
    for (const series of gen) {
      const v = series.get(h);
      if (v === undefined) complete = false;
      else g += v;
    }
    if (!complete) {
      skipped++;
      continue;
    }
    const share = g / (l as number);
    shares.push(share);
    prices.push(p);
    // A share below the first edge (only possible with custom edges) goes into the first bucket.
    const bucket = [...buckets].reverse().find((b) => share >= b.from) ?? buckets[0];
    if (bucket === undefined) continue;
    const hour = zonedParts(h, input.timeZone).hour;
    bucket.sum[hour] = (bucket.sum[hour] as number) + p;
    bucket.count[hour] = (bucket.count[hour] as number) + 1;
  }
  if (skipped > 0) notes.push(`${input.area}: ${skipped} priced hour(s) without complete generation and load data are left out.`);
  const unit = [...new Set(input.price.map((s) => s.unit))].join(',');
  return buildResult(
    'renewable-profile',
    { area: input.area, timeZone: input.timeZone, buckets: edges.join(',') },
    used,
    notes,
    {
      area: input.area,
      timeZone: input.timeZone,
      unit,
      hours: shares.length,
      meanShare: round(mean(shares), 4),
      correlation: round(correlation(shares, prices), 4),
      buckets: buckets.map((b) => {
        const n = b.count.reduce((s, c) => s + c, 0);
        const total = b.sum.reduce((s, c) => s + c, 0);
        return {
          from: b.from,
          to: b.to,
          hours: n,
          meanPrice: n > 0 ? round(total / n, 2) : null,
          byHour: b.sum.map((s, i) => ((b.count[i] as number) > 0 ? round(s / (b.count[i] as number), 2) : null)),
          hoursByHour: [...b.count],
        };
      }),
    },
    options.range !== undefined ? { range: options.range } : {},
  );
}
