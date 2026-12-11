import { ConfigError, NoDataError } from '../core/errors.js';
import type { MetricId } from '../core/metrics.js';
import type { Outage } from '../core/outage.js';
import type { Series, SourceId } from '../core/series.js';
import { DELIVERY_TIME_ZONE, type Interval } from '../core/time.js';
import { getZone, neighbours } from '../core/zones.js';
import { borderCapacity, DEFAULT_CONGESTION_THRESHOLD, type BorderCapacityData, type BorderDirectionInput } from './border-capacity.js';
import {
  SeriesLoader,
  WIND_SOLAR_PSR_TYPES,
  describe,
  missingData,
  requireAreas,
  type AnalysisReader,
  type AnalysisResult,
  type SeriesSelection,
} from './common.js';
import { DEFAULT_FREQUENCY_AREAS, frequencyAnalysis, type FrequencyData } from './frequency.js';
import { mtuSpread, type MtuSpreadData } from './mtu-spread.js';
import { negativePrices, type NegativePricesData } from './negative-prices.js';
import { neighbourSpreads, type NeighbourBorderInput, type NeighbourSpreadsData } from './neighbour-spreads.js';
import { powerMargin, type PowerMarginData } from './power-margin.js';
import { renewableProfile, type RenewableProfileData } from './renewable-profile.js';

/** Options of an analysis run against a store. */
export interface AnalysisOptions {
  /** Bidding zones (or synchronous areas for `frequency`). */
  areas?: string[];
  /** The other side of a border, for the border analyses; without it every neighbour with data is used. */
  areaTo?: string;
  /** Only data in `[start, end)`. */
  range?: Interval;
  /** Use series of this source only. */
  source?: SourceId;
  /** Congestion threshold of `border-capacity` (share of the offered capacity). */
  threshold?: number;
}

/** A table for the CLI: values already formatted. */
export interface AnalysisTable {
  title?: string;
  header: string[];
  rows: string[][];
}

export interface AnalysisDefinition {
  name: string;
  title: string;
  summary: string;
  run(reader: AnalysisReader, options: AnalysisOptions): Promise<AnalysisResult>;
  tables(result: AnalysisResult): AnalysisTable[];
}

type WindSolar = Partial<Record<(typeof WIND_SOLAR_PSR_TYPES)[number], Series[]>>;

async function loadWindSolar(loader: SeriesLoader, metric: MetricId, area: string): Promise<WindSolar> {
  const out: WindSolar = {};
  for (const psr of WIND_SOLAR_PSR_TYPES) out[psr] = await loader.load({ metric, area, psrType: psr });
  return out;
}

/** Throws the missing-data error of the first selection when no area had any of the required data. */
function ensureSome(found: number, first: SeriesSelection, source: SourceId | undefined): void {
  if (found === 0) throw missingData(first, source);
}

function withLoaderNotes<D>(result: AnalysisResult<D>, loader: SeriesLoader): AnalysisResult<D> {
  const notes = [...loader.notes];
  if (loader.sourcesUsed.size > 1) {
    notes.push(`The result combines data from several sources (${[...loader.sourcesUsed].sort().join(', ')}); choose one with --source.`);
  }
  return notes.length === 0 ? result : { ...result, notes: [...new Set([...notes, ...result.notes])] };
}

function rangeOption(options: AnalysisOptions): { range?: Interval } {
  return options.range !== undefined ? { range: options.range } : {};
}

/** Formats a number for a table: `-` for null, fixed digits otherwise. */
export function cell(value: number | null | undefined, digits = 2): string {
  return value === null || value === undefined ? '-' : value.toFixed(digits);
}

function pct(value: number | null | undefined): string {
  return value === null || value === undefined ? '-' : `${(value * 100).toFixed(1)}%`;
}


const negativePricesDef: AnalysisDefinition = {
  name: 'negative-prices',
  title: 'Negative day-ahead prices',
  summary: 'Hours with negative day-ahead prices per month, and the wind and solar share of load in them',
  async run(reader, options) {
    const areas = requireAreas(options.areas, this.name);
    const loader = new SeriesLoader(reader, options.range, options.source);
    const zones = [];
    for (const area of areas) {
      zones.push({
        area,
        price: await loader.load({ metric: 'price.dayAhead', area }),
        windSolar: await loadWindSolar(loader, 'generation.actual', area),
        load: await loader.load({ metric: 'load.actual', area }),
      });
    }
    ensureSome(zones.filter((z) => z.price.length > 0).length, { metric: 'price.dayAhead', area: areas[0] as string }, options.source);
    return withLoaderNotes(negativePrices(zones, rangeOption(options)), loader);
  },
  tables(result) {
    const data = result.data as NegativePricesData;
    return [
      {
        header: ['area', 'month', 'unit', 'hours', 'neg h', 'neg %', 'zero h', 'min', 'mean neg', 'ws share', 'ws share neg'],
        rows: data.rows.map((r) => [
          r.area,
          r.month,
          r.unit,
          cell(r.pricedHours, 2),
          cell(r.negativeHours, 2),
          pct(r.negativeShare),
          cell(r.zeroHours, 2),
          cell(r.minPrice),
          cell(r.meanNegativePrice),
          pct(r.windSolarShare),
          pct(r.windSolarShareNegative),
        ]),
      },
    ];
  },
};

const mtuSpreadDef: AnalysisDefinition = {
  name: 'mtu-spread',
  title: 'Day-ahead price steps before and after the 15-minute MTU',
  summary: 'Price variability and intra-hour spreads per month, before and after the switch to 15-minute periods',
  async run(reader, options) {
    const areas = requireAreas(options.areas, this.name);
    const loader = new SeriesLoader(reader, options.range, options.source);
    const zones = [];
    for (const area of areas) zones.push({ area, price: await loader.load({ metric: 'price.dayAhead', area }) });
    ensureSome(zones.filter((z) => z.price.length > 0).length, { metric: 'price.dayAhead', area: areas[0] as string }, options.source);
    return withLoaderNotes(mtuSpread(zones, rangeOption(options)), loader);
  },
  tables(result) {
    const data = result.data as MtuSpreadData;
    return [
      {
        title: `15-minute MTU from ${data.switchAt}`,
        header: ['area', 'month', 'phase', 'min', 'periods', 'mean', 'std', '|step|', '|hour step|', 'intra-h mean', 'intra-h max'],
        rows: data.rows.map((r) => [
          r.area,
          r.month,
          r.phase,
          r.periodMinutes,
          String(r.periods),
          cell(r.meanPrice),
          cell(r.stdPrice),
          cell(r.meanAbsStep),
          cell(r.meanAbsHourlyStep),
          cell(r.meanIntraHourSpread),
          cell(r.maxIntraHourSpread),
        ]),
      },
    ];
  },
};

const neighbourSpreadsDef: AnalysisDefinition = {
  name: 'neighbour-spreads',
  title: 'Price spreads and flows to neighbours',
  summary: 'Day-ahead price spread to each neighbour, price convergence, and whether physical flows follow the spread',
  async run(reader, options) {
    const areas = requireAreas(options.areas, this.name);
    const loader = new SeriesLoader(reader, options.range, options.source);
    const borders: NeighbourBorderInput[] = [];
    for (const area of areas) {
      const priceFrom = await loader.load({ metric: 'price.dayAhead', area });
      const targets =
        options.areaTo !== undefined
          ? [options.areaTo]
          : [...new Set([...neighbours(area), ...(await loader.areasTo('flow.physical', area))])].sort();
      for (const areaTo of targets) {
        if (areaTo === area) continue;
        const priceTo = await loader.load({ metric: 'price.dayAhead', area: areaTo });
        if (options.areaTo === undefined && priceTo.length === 0) continue;
        borders.push({
          area,
          areaTo,
          priceFrom,
          priceTo,
          flowForward: await loader.load({ metric: 'flow.physical', area, areaTo }),
          flowBackward: await loader.load({ metric: 'flow.physical', area: areaTo, areaTo: area }),
        });
      }
    }
    if (!borders.some((b) => b.priceFrom.length > 0 && b.priceTo.length > 0)) {
      const area = areas[0] as string;
      const own = await loader.load({ metric: 'price.dayAhead', area });
      const missing = own.length === 0 ? area : (options.areaTo ?? neighbours(area)[0] ?? area);
      throw new NoDataError(
        `${missingData({ metric: 'price.dayAhead', area: missing }, options.source).message} ` +
          `The analysis needs day-ahead prices of ${area} and of at least one neighbour.`,
      );
    }
    return withLoaderNotes(neighbourSpreads(borders, rangeOption(options)), loader);
  },
  tables(result) {
    const data = result.data as NeighbourSpreadsData;
    return [
      {
        header: ['border', 'unit', 'hours', 'spread', '|spread|', 'converged', 'flow h', 'net flow', 'to high', 'adverse', 'corr'],
        rows: data.rows.map((r) => [
          `${r.area}>${r.areaTo}`,
          r.unit,
          String(r.hours),
          cell(r.meanSpread),
          cell(r.meanAbsSpread),
          pct(r.convergedShare),
          String(r.flowHours),
          cell(r.meanNetFlow, 0),
          String(r.flowToHighPriceHours),
          String(r.adverseFlowHours),
          cell(r.correlation, 3),
        ]),
      },
    ];
  },
};

const frequencyDef: AnalysisDefinition = {
  name: 'frequency',
  title: 'Grid frequency quality',
  summary: 'Frequency distribution, time outside deviation bands, and the profile within the hour per synchronous area',
  async run(reader, options) {
    const areas = options.areas !== undefined && options.areas.length > 0 ? options.areas : [...DEFAULT_FREQUENCY_AREAS];
    const loader = new SeriesLoader(reader, options.range, options.source);
    const inputs = [];
    for (const area of areas) inputs.push({ area, series: await loader.load({ metric: 'frequency', area }) });
    ensureSome(inputs.filter((i) => i.series.length > 0).length, { metric: 'frequency', area: areas[0] as string }, options.source);
    const present = inputs.filter((i) => i.series.length > 0);
    const notes = inputs.filter((i) => i.series.length === 0).map((i) => `No frequency for ${i.area}; the area is left out.`);
    const result = frequencyAnalysis(present, rangeOption(options));
    return withLoaderNotes({ ...result, notes: [...notes, ...result.notes] }, loader);
  },
  tables(result) {
    const data = result.data as FrequencyData;
    const bands = data.bandsMhz.map((b) => `>±${b} mHz`);
    const tables: AnalysisTable[] = [
      {
        title: `Deviation from ${data.nominalHz} Hz`,
        header: ['area', 'period s', 'hours', 'mean Hz', 'std mHz', 'min Hz', 'max Hz', 'p1', 'p99', ...bands, 'boundary ratio'],
        rows: data.areas.map((a) => [
          a.area,
          a.periodSeconds,
          cell(a.coveredHours, 1),
          cell(a.meanHz, 4),
          cell(a.stdMhz, 1),
          cell(a.minHz, 3),
          cell(a.maxHz, 3),
          cell(a.percentiles.p1, 3),
          cell(a.percentiles.p99, 3),
          ...data.bandsMhz.map((b) => pct(a.outside[String(b)])),
          cell(a.hourBoundaryRatio, 2),
        ]),
      },
    ];
    return tables;
  },
};

const renewableProfileDef: AnalysisDefinition = {
  name: 'renewable-profile',
  title: 'Price profile by wind and solar share',
  summary: 'Mean day-ahead price by wind and solar share of load and by local hour of day',
  async run(reader, options) {
    const areas = requireAreas(options.areas, this.name);
    if (areas.length > 1) throw new ConfigError(`The analysis '${this.name}' takes one area.`);
    const area = areas[0] as string;
    const loader = new SeriesLoader(reader, options.range, options.source);
    const price = await loader.require({ metric: 'price.dayAhead', area });
    const load = await loader.require({ metric: 'load.actual', area });
    const windSolar = await loadWindSolar(loader, 'generation.actual', area);
    if (WIND_SOLAR_PSR_TYPES.every((p) => (windSolar[p] ?? []).length === 0)) {
      throw missingData({ metric: 'generation.actual', area, psrType: 'B16' }, options.source);
    }
    const timeZone = getZone(area)?.timeZone ?? DELIVERY_TIME_ZONE;
    return withLoaderNotes(renewableProfile({ area, timeZone, price, windSolar, load }, rangeOption(options)), loader);
  },
  tables(result) {
    const data = result.data as RenewableProfileData;
    const label = (b: { from: number; to: number | null }) =>
      b.to === null ? `>=${Math.round(b.from * 100)}%` : `${Math.round(b.from * 100)}-${Math.round(b.to * 100)}%`;
    return [
      {
        title: `${data.area}: ${data.hours} hours, mean share ${pct(data.meanShare)}, correlation ${cell(data.correlation, 3)}`,
        header: ['share', 'hours', `mean ${data.unit}`],
        rows: data.buckets.map((b) => [label(b), String(b.hours), cell(b.meanPrice)]),
      },
      {
        title: `Mean price by local hour (${data.timeZone})`,
        header: ['hour', ...data.buckets.map(label)],
        rows: Array.from({ length: 24 }, (_, h) => [String(h).padStart(2, '0'), ...data.buckets.map((b) => cell(b.byHour[h]))]),
      },
    ];
  },
};

async function borderOutages(reader: AnalysisReader, a: string, b: string, range: Interval | undefined): Promise<Outage[]> {
  if (reader.readOutages === undefined) return [];
  const filter = (area: string, areaTo: string) => ({
    assetKind: 'transmission' as const,
    area,
    areaTo,
    ...(range !== undefined ? { range } : {}),
  });
  return [...(await reader.readOutages(filter(a, b))), ...(await reader.readOutages(filter(b, a)))];
}

const borderCapacityDef: AnalysisDefinition = {
  name: 'border-capacity',
  title: 'Border utilisation and congestion',
  summary: 'How often scheduled exchange reaches the day-ahead offered capacity, with price spreads and border outages',
  async run(reader, options) {
    const areas = requireAreas(options.areas, this.name);
    const threshold = options.threshold ?? DEFAULT_CONGESTION_THRESHOLD;
    if (!(threshold > 0 && threshold <= 1.5)) throw new ConfigError('The threshold must be a share above 0 and at most 1.5.');
    const loader = new SeriesLoader(reader, options.range, options.source);
    const directions: BorderDirectionInput[] = [];
    const outages: Outage[] = [];
    const seen = new Set<string>();
    for (const area of areas) {
      // Without --area-to: every area with stored offered capacity or scheduled exchange, in either direction.
      const targets = new Set(
        options.areaTo !== undefined
          ? [options.areaTo]
          : [
              ...(await loader.areasTo('capacity.offeredDayAhead', area)),
              ...(await loader.areasTo('exchange.scheduled', area)),
              ...(await loader.areasFrom('capacity.offeredDayAhead', area)),
              ...(await loader.areasFrom('exchange.scheduled', area)),
            ],
      );
      for (const areaTo of [...targets].sort()) {
        if (areaTo === area) continue;
        const key = [area, areaTo].sort().join('|');
        if (seen.has(key)) continue;
        seen.add(key);
        for (const [from, to] of [
          [area, areaTo],
          [areaTo, area],
        ] as const) {
          directions.push({
            from,
            to,
            exchange: await loader.load({ metric: 'exchange.scheduled', area: from, areaTo: to }),
            capacity: await loader.load({ metric: 'capacity.offeredDayAhead', area: from, areaTo: to }),
            priceFrom: await loader.load({ metric: 'price.dayAhead', area: from }),
            priceTo: await loader.load({ metric: 'price.dayAhead', area: to }),
          });
        }
        outages.push(...(await borderOutages(reader, area, areaTo, options.range)));
      }
    }
    const complete = directions.filter((d) => d.exchange.length > 0 && d.capacity.length > 0);
    if (complete.length === 0) {
      const area = areas[0] as string;
      const areaTo = options.areaTo ?? directions[0]?.to ?? neighbours(area)[0] ?? area;
      const first = directions[0];
      const metric: MetricId = first !== undefined && first.capacity.length > 0 ? 'exchange.scheduled' : 'capacity.offeredDayAhead';
      throw missingData({ metric, area, areaTo }, options.source);
    }
    const notes: string[] =
      reader.readOutages === undefined ? ['This store reader cannot read outages; border outages are not shown.'] : [];
    const result = borderCapacity({ directions: complete, outages }, { threshold, ...rangeOption(options) });
    const skipped = directions
      .filter((d) => !complete.includes(d))
      .map((d) => `${d.from}>${d.to}: no ${d.capacity.length === 0 ? describe({ metric: 'capacity.offeredDayAhead', area: d.from, areaTo: d.to }) : describe({ metric: 'exchange.scheduled', area: d.from, areaTo: d.to })}; the direction is left out.`);
    return withLoaderNotes({ ...result, notes: [...new Set([...notes, ...skipped, ...result.notes])] }, loader);
  },
  tables(result) {
    const data = result.data as BorderCapacityData;
    return [
      {
        title: `Congested: exchange >= ${(data.threshold * 100).toFixed(0)}% of the offered capacity`,
        header: ['direction', 'hours', 'capacity', 'exchange', 'util', 'congested', 'share', 'spread cong', 'spread free', 'outage h', 'cong+outage'],
        rows: data.rows.map((r) => [
          `${r.from}>${r.to}`,
          String(r.hours),
          cell(r.meanCapacityMw, 0),
          cell(r.meanExchangeMw, 0),
          pct(r.meanUtilisation),
          String(r.congestedHours),
          pct(r.congestedShare),
          cell(r.meanSpreadCongested),
          cell(r.meanSpreadUncongested),
          String(r.outageHours),
          String(r.congestedOutageHours),
        ]),
      },
    ];
  },
};

const powerMarginDef: AnalysisDefinition = {
  name: 'power-margin',
  title: 'Day-ahead power margin indicator',
  summary: 'Installed dispatchable capacity minus unit outages, plus the wind and solar forecast, minus the load forecast',
  async run(reader, options) {
    const areas = requireAreas(options.areas, this.name);
    if (areas.length > 1) throw new ConfigError(`The analysis '${this.name}' takes one area.`);
    const area = areas[0] as string;
    const loader = new SeriesLoader(reader, options.range, options.source);
    const loadForecast = await loader.require({ metric: 'load.forecastDayAhead', area });
    const windSolarForecast = await loadWindSolar(loader, 'generation.forecastWindSolar', area);
    // Installed capacity is yearly: read it without the range, so the value of the year the range starts in counts.
    const yearly = new SeriesLoader(reader, undefined, options.source);
    const installed: Record<string, Series[]> = {};
    for (const psr of await yearly.psrTypes('capacity.installed', area)) {
      if ((WIND_SOLAR_PSR_TYPES as readonly string[]).includes(psr)) continue;
      installed[psr] = await yearly.load({ metric: 'capacity.installed', area, psrType: psr });
    }
    loader.notes.push(...yearly.notes);
    if (Object.keys(installed).length === 0) throw missingData({ metric: 'capacity.installed', area, psrType: 'B04' }, options.source);
    const notes: string[] = [];
    let outages: Outage[] = [];
    if (reader.readOutages === undefined) notes.push('This store reader cannot read outages; nothing is subtracted for outages.');
    else {
      const range = options.range !== undefined ? { range: options.range } : {};
      outages = [
        ...(await reader.readOutages({ assetKind: 'production', area, ...range })),
        ...(await reader.readOutages({ assetKind: 'generation', area, ...range })),
      ];
    }
    const result = powerMargin({ area, loadForecast, windSolarForecast, installed, outages }, rangeOption(options));
    return withLoaderNotes({ ...result, notes: [...notes, ...result.notes] }, loader);
  },
  tables(result) {
    const data = result.data as PowerMarginData;
    return [
      {
        title: `${data.area}: outages from ${data.outageAssetKind === 'mixed' ? 'production and generation' : (data.outageAssetKind ?? 'no')} units`,
        header: ['month', 'hours', 'min MW', 'min at', 'mean MW', 'p5 MW', 'neg h', 'load', 'dispatchable', 'unavailable', 'wind+solar'],
        rows: data.rows.map((r) => [
          r.month,
          String(r.hours),
          cell(r.minMarginMw, 0),
          r.minAt ?? '-',
          cell(r.meanMarginMw, 0),
          cell(r.p5MarginMw, 0),
          String(r.negativeHours),
          cell(r.meanLoadMw, 0),
          cell(r.meanDispatchableMw, 0),
          cell(r.meanUnavailableMw, 0),
          cell(r.meanWindSolarMw, 0),
        ]),
      },
    ];
  },
};

/** Every analysis, in the order of design §10. */
export const ANALYSES: readonly AnalysisDefinition[] = Object.freeze([
  negativePricesDef,
  mtuSpreadDef,
  neighbourSpreadsDef,
  frequencyDef,
  renewableProfileDef,
  borderCapacityDef,
  powerMarginDef,
]);

export function getAnalysis(name: string): AnalysisDefinition | undefined {
  return ANALYSES.find((a) => a.name === name);
}

/** Runs an analysis by name against a store reader. */
export async function runAnalysis(reader: AnalysisReader, name: string, options: AnalysisOptions = {}): Promise<AnalysisResult> {
  const def = getAnalysis(name);
  if (def === undefined) {
    throw new ConfigError(`Unknown analysis '${name}'. Known: ${ANALYSES.map((a) => a.name).join(', ')}.`);
  }
  return def.run(reader, options);
}
