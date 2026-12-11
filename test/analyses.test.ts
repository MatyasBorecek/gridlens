import { describe, expect, it } from 'vitest';
import {
  ANALYSES,
  borderCapacity,
  frequencyAnalysis,
  getAnalysis,
  mtuSpread,
  negativePrices,
  neighbourSpreads,
  powerMargin,
  renewableProfile,
  runAnalysis,
  type AnalysisReader,
} from '../src/analyses/index.js';
import { correlation, meanOver, percentileSorted, round, toPeriods } from '../src/analyses/common.js';
import { ConfigError, NoDataError } from '../src/core/errors.js';
import type { Licence } from '../src/core/licence.js';
import type { MetricId } from '../src/core/metrics.js';
import { latestOutageVersions, type Outage } from '../src/core/outage.js';
import type { Resolution } from '../src/core/resolution.js';
import { seriesKey, type Series } from '../src/core/series.js';
import type { Interval } from '../src/core/time.js';
import type { CoverageRow, OutageFilter, SeriesKeyFields } from '../src/store/store.js';
import { CLOSED_LICENCE, HOUR, MTU_SWITCH, OPEN_LICENCE, QUARTER } from './helpers/fake-adapter.js';

const STEP: Partial<Record<Resolution, number>> = { PT60M: HOUR, PT15M: QUARTER, PT1M: 60_000 };

interface SeriesOptions {
  areaTo?: string;
  psrType?: string;
  unit?: Series['unit'];
  licence?: Licence;
  source?: Series['source'];
}

function series(
  metric: MetricId,
  area: string,
  resolution: Resolution,
  start: number,
  values: readonly (number | null)[],
  opts: SeriesOptions = {},
): Series {
  const step = STEP[resolution] ?? HOUR;
  const unit = opts.unit ?? (metric === 'price.dayAhead' ? 'EUR/MWh' : metric === 'frequency' ? 'Hz' : 'MW');
  return {
    source: opts.source ?? 'entsoe',
    metric,
    area,
    ...(opts.areaTo !== undefined ? { areaTo: opts.areaTo } : {}),
    ...(opts.psrType !== undefined ? { psrType: opts.psrType } : {}),
    resolution,
    unit,
    licence: opts.licence ?? OPEN_LICENCE,
    points: values.map((v, i) => ({ t: start + i * step, v })),
  };
}

function outage(fields: Partial<Outage> & Pick<Outage, 'assetKind' | 'area' | 'start' | 'end'>): Outage {
  return {
    source: 'entsoe',
    kind: 'planned',
    status: 'active',
    documentId: 'doc-1',
    revision: 1,
    createdAt: null,
    assetId: null,
    assetName: null,
    psrType: null,
    nominalMw: null,
    availableMw: null,
    unavailableMw: null,
    reason: null,
    licence: OPEN_LICENCE,
    ...fields,
  };
}

/** An in-memory store reader: the analyses read through the same interface as from DuckDB. */
class MemoryReader implements AnalysisReader {
  constructor(
    private readonly stored: Series[],
    private readonly outages: Outage[] = [],
  ) {}

  coverage(): Promise<CoverageRow[]> {
    return Promise.resolve(
      this.stored
        .map((s) => ({
          source: s.source,
          metric: s.metric,
          area: s.area,
          ...(s.areaTo !== undefined ? { areaTo: s.areaTo } : {}),
          ...(s.psrType !== undefined ? { psrType: s.psrType } : {}),
          resolution: s.resolution,
          key: seriesKey(s),
          unit: s.unit,
          first: s.points[0]?.t ?? 0,
          last: s.points.at(-1)?.t ?? 0,
          points: s.points.length,
          nulls: s.points.filter((p) => p.v === null).length,
          licence: s.licence,
          lastFetchedAt: 0,
        }))
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)),
    );
  }

  readSeries(key: SeriesKeyFields, range?: Interval): Promise<Series | undefined> {
    const s = this.stored.find((x) => seriesKey(x) === seriesKey(key));
    if (s === undefined) return Promise.resolve(undefined);
    const points = range === undefined ? s.points : s.points.filter((p) => p.t >= range.start && p.t < range.end);
    return Promise.resolve({ ...s, points });
  }

  readOutages(filter: OutageFilter = {}): Promise<Outage[]> {
    const matching = this.outages.filter(
      (o) =>
        (filter.source === undefined || o.source === filter.source) &&
        (filter.assetKind === undefined || o.assetKind === filter.assetKind) &&
        (filter.area === undefined || o.area === filter.area) &&
        (filter.areaTo === undefined || o.areaTo === filter.areaTo) &&
        (filter.range === undefined || (o.start < filter.range.end && o.end > filter.range.start)),
    );
    return Promise.resolve(filter.latestOnly === false ? matching : latestOutageVersions(matching));
  }
}

/** A reader without outage support, as a plain `StoreReader`. */
function seriesOnly(reader: MemoryReader): AnalysisReader {
  return { coverage: () => reader.coverage(), readSeries: (k, r) => reader.readSeries(k, r) };
}

describe('analyses: helpers', () => {
  it('joins series into periods, the finer resolution winning where they overlap', () => {
    const hourly = series('price.dayAhead', 'CZ', 'PT60M', MTU_SWITCH - HOUR, [1, 2]);
    const quarters = series('price.dayAhead', 'CZ', 'PT15M', MTU_SWITCH, [3, null, 5, 6]);
    const periods = toPeriods([hourly, quarters]);
    expect(periods.map((p) => [p.start - MTU_SWITCH, p.end - p.start, p.v])).toEqual([
      [-HOUR, HOUR, 1],
      [0, QUARTER, 3],
      [QUARTER, QUARTER, 2],
      [2 * QUARTER, QUARTER, 5],
      [3 * QUARTER, QUARTER, 6],
    ]);
    expect(meanOver(periods, MTU_SWITCH - HOUR, MTU_SWITCH)).toBe(1);
    // The hourly value fills the quarter that the finer series leaves empty.
    expect(meanOver(periods, MTU_SWITCH, MTU_SWITCH + HOUR)).toBe(4);
    // Without the coarser series the null quarter leaves the hour incompletely covered.
    expect(meanOver(toPeriods([quarters]), MTU_SWITCH, MTU_SWITCH + HOUR)).toBeUndefined();
  });

  it('computes correlation, nearest-rank percentiles and rounding', () => {
    expect(correlation([1, 2, 3], [2, 4, 6])).toBeCloseTo(1, 10);
    expect(correlation([1, 1], [2, 3])).toBeNull();
    expect(correlation([1], [2])).toBeNull();
    expect(percentileSorted([1, 2, 3, 4], 0.5)).toBe(2);
    expect(percentileSorted([], 0.5)).toBeNull();
    expect(round(-0.0001, 2)).toBe(0);
    expect(round(null)).toBeNull();
    expect(round(1.23456, 3)).toBe(1.235);
  });
});

describe('analyses: negative prices', () => {
  const start = Date.UTC(2025, 2, 1, 0);

  it('counts negative hours per month and the wind and solar share of load', () => {
    const result = negativePrices([
      {
        area: 'CZ',
        price: [series('price.dayAhead', 'CZ', 'PT60M', start, [10, -5, 0, -15])],
        windSolar: {
          B16: [series('generation.actual', 'CZ', 'PT60M', start, [100, 100, 100, 100], { psrType: 'B16' })],
          B19: [series('generation.actual', 'CZ', 'PT60M', start, [0, 200, 300, 300], { psrType: 'B19' })],
        },
        load: [series('load.actual', 'CZ', 'PT60M', start, [400, 400, 400, 400])],
      },
    ]);
    expect(result.data.rows).toEqual([
      {
        area: 'CZ',
        month: '2025-03',
        unit: 'EUR/MWh',
        pricedHours: 4,
        negativeHours: 2,
        negativeShare: 0.5,
        zeroHours: 1,
        minPrice: -15,
        meanNegativePrice: -10,
        windSolarShare: 0.75,
        windSolarShareNegative: 0.875,
        shareHours: 4,
      },
    ]);
    expect(result.notes.some((n) => n.includes('B18') && n.includes('zero'))).toBe(true);
    expect(result.redistributable).toBe(true);
    expect(result.inputs).toHaveLength(4);
    expect(result.range).toEqual({ start: '2025-03-01T00:00:00.000Z', end: '2025-03-01T04:00:00.000Z' });
  });

  it('weights quarter-hours by their length across the MTU switch', () => {
    const result = negativePrices([
      {
        area: 'CZ',
        price: [
          series('price.dayAhead', 'CZ', 'PT60M', MTU_SWITCH - 2 * HOUR, [5, -1]),
          series('price.dayAhead', 'CZ', 'PT15M', MTU_SWITCH, [-4, 0, 2, -8]),
        ],
      },
    ]);
    expect(result.data.rows).toMatchObject([
      { month: '2025-09', pricedHours: 2, negativeHours: 1, negativeShare: 0.5, zeroHours: 0, minPrice: -1, meanNegativePrice: -1 },
      { month: '2025-10', pricedHours: 1, negativeHours: 0.5, negativeShare: 0.5, zeroHours: 0.25, minPrice: -8, meanNegativePrice: -6 },
    ]);
    expect(result.data.rows[0]?.windSolarShare).toBeNull();
    expect(result.notes.some((n) => n.includes('No actual load for CZ'))).toBe(true);
  });

  it('marks a result with a restricted input as not redistributable and skips a zone without prices', () => {
    const result = negativePrices([
      {
        area: 'CZ',
        price: [series('price.dayAhead', 'CZ', 'PT60M', start, [1, 2])],
        windSolar: { B16: [series('generation.actual', 'CZ', 'PT60M', start, [1, 1], { psrType: 'B16' })] },
        load: [series('load.actual', 'CZ', 'PT60M', start, [10, 10], { licence: CLOSED_LICENCE })],
      },
      { area: 'SK', price: [] },
    ]);
    expect(result.redistributable).toBe(false);
    expect(result.licences.map((l) => l.id).sort()).toEqual(['CC-BY-4.0', 'RESTRICTED']);
    expect(result.data.rows.map((r) => r.area)).toEqual(['CZ']);
    expect(result.notes).toContain('No day-ahead prices for SK; the zone is left out.');
  });

  it('leaves out price hours without complete generation and load data from the shares', () => {
    const result = negativePrices([
      {
        area: 'CZ',
        price: [series('price.dayAhead', 'CZ', 'PT60M', start, [-1, -2])],
        windSolar: { B16: [series('generation.actual', 'CZ', 'PT60M', start, [100, null], { psrType: 'B16' })] },
        load: [series('load.actual', 'CZ', 'PT60M', start, [200, 200])],
      },
    ]);
    expect(result.data.rows[0]).toMatchObject({ negativeHours: 2, shareHours: 1, windSolarShare: 0.5 });
    expect(result.notes.some((n) => n.startsWith('CZ: 1 price period(s)'))).toBe(true);
  });
});

describe('analyses: MTU spread', () => {
  it('compares price steps before and after the 15-minute MTU', () => {
    const result = mtuSpread([
      {
        area: 'CZ',
        price: [
          series('price.dayAhead', 'CZ', 'PT60M', MTU_SWITCH - 3 * HOUR, [10, 20, 15]),
          series('price.dayAhead', 'CZ', 'PT15M', MTU_SWITCH, [10, 30, 20, 20, 40, 40, 40, 40]),
        ],
      },
    ]);
    expect(result.data.switchAt).toBe('2025-09-30T22:00:00.000Z');
    const before = {
      area: 'CZ',
      phase: 'before',
      periodMinutes: '60',
      periods: 3,
      meanPrice: 15,
      stdPrice: 4.08,
      meanAbsStep: 7.5,
      meanAbsHourlyStep: 7.5,
      meanIntraHourSpread: null,
      maxIntraHourSpread: null,
    };
    const after = {
      area: 'CZ',
      phase: 'after',
      periodMinutes: '15',
      periods: 8,
      meanPrice: 30,
      stdPrice: 11.18,
      meanAbsStep: 7.14,
      meanAbsHourlyStep: 20,
      meanIntraHourSpread: 10,
      maxIntraHourSpread: 20,
    };
    expect(result.data.rows).toEqual([
      { ...before, month: '2025-09' },
      { ...after, month: '2025-10' },
      { ...before, month: 'all' },
      { ...after, month: 'all' },
    ]);
  });
});

describe('analyses: neighbour spreads', () => {
  const start = Date.UTC(2025, 5, 1, 0);
  const prices = (area: string, values: number[], unit: Series['unit'] = 'EUR/MWh') =>
    series('price.dayAhead', area, 'PT60M', start, values, { unit });
  const flow = (area: string, areaTo: string, values: number[]) => series('flow.physical', area, 'PT60M', start, values, { areaTo });

  it('measures spreads, convergence and whether flows follow the price', () => {
    const result = neighbourSpreads([
      {
        area: 'CZ',
        areaTo: 'DE-LU',
        priceFrom: [prices('CZ', [50, 50, 50, 50])],
        priceTo: [prices('DE-LU', [60, 50, 40, 70])],
        flowForward: [flow('CZ', 'DE-LU', [100, 0, 0, 0])],
        flowBackward: [flow('DE-LU', 'CZ', [0, 0, 200, 300])],
      },
    ]);
    expect(result.data.rows).toEqual([
      {
        area: 'CZ',
        areaTo: 'DE-LU',
        unit: 'EUR/MWh',
        hours: 4,
        meanSpread: 5,
        meanAbsSpread: 10,
        convergedShare: 0.25,
        flowHours: 4,
        meanNetFlow: -100,
        flowToHighPriceHours: 2,
        adverseFlowHours: 1,
        correlation: -0.1414,
      },
    ]);
  });

  it('counts a missing direction as zero, and leaves out borders without prices or with two currencies', () => {
    const result = neighbourSpreads([
      {
        area: 'CZ',
        areaTo: 'DE-LU',
        priceFrom: [prices('CZ', [50, 50])],
        priceTo: [prices('DE-LU', [60, 40])],
        flowForward: [flow('CZ', 'DE-LU', [100, 100])],
        flowBackward: [],
      },
      {
        area: 'CZ',
        areaTo: 'PL',
        priceFrom: [prices('CZ', [50, 50])],
        priceTo: [],
        flowForward: [],
        flowBackward: [],
      },
      {
        area: 'NL',
        areaTo: 'GB',
        priceFrom: [prices('NL', [50, 50])],
        priceTo: [prices('GB', [40, 40], 'GBP/MWh')],
        flowForward: [],
        flowBackward: [],
      },
    ]);
    expect(result.data.rows).toHaveLength(1);
    expect(result.data.rows[0]).toMatchObject({ flowHours: 2, meanNetFlow: 100, flowToHighPriceHours: 1, adverseFlowHours: 1 });
    expect(result.notes).toContain('No physical flow DE-LU>CZ stored; counted as zero.');
    expect(result.notes.some((n) => n.startsWith('CZ>PL: prices of PL are missing'))).toBe(true);
    expect(result.notes.some((n) => n.startsWith('NL>GB: prices are in EUR/MWh and GBP/MWh'))).toBe(true);
  });
});

describe('analyses: frequency', () => {
  const start = Date.UTC(2025, 5, 1, 0);

  it('describes the distribution, the time outside bands and the boundary of the hour', () => {
    const result = frequencyAnalysis([
      { area: 'CE', series: [series('frequency', 'CE', 'PT15M', start, [50.03, 50.06, 49.88, 50.02])] },
      { area: 'GB', series: [] },
    ]);
    expect(result.notes).toEqual(['No frequency data for GB; the area is left out.']);
    const [ce] = result.data.areas;
    expect(ce).toMatchObject({
      area: 'CE',
      periodSeconds: '900',
      samples: 4,
      coveredHours: 1,
      meanHz: 49.9975,
      stdMhz: 69.42,
      minHz: 49.88,
      maxHz: 50.06,
      percentiles: { p1: 49.88, p5: 49.88, p50: 50.02, p95: 50.06, p99: 50.06 },
      outside: { '50': 0.5, '100': 0.25 },
      histogram: [
        { fromMhz: -120, share: 0.25 },
        { fromMhz: 20, share: 0.25 },
        { fromMhz: 30, share: 0.25 },
        { fromMhz: 60, share: 0.25 },
      ],
      // Minute 0 deviates by 30 mHz, the other quarters by 66.67 mHz on average.
      hourBoundaryRatio: 0.45,
    });
    expect(ce?.minuteProfile?.[0]).toEqual({ minute: 0, meanMhz: 30, meanAbsMhz: 30 });
    expect(ce?.minuteProfile?.[5]).toEqual({ minute: 5, meanMhz: null, meanAbsMhz: null });
  });

  it('has no minute profile for hourly data and takes custom bands', () => {
    const result = frequencyAnalysis([{ area: 'CE', series: [series('frequency', 'CE', 'PT60M', start, [50.01, 49.97])] }], {
      bandsMhz: [20],
    });
    expect(result.data.areas[0]).toMatchObject({ minuteProfile: null, hourBoundaryRatio: null, outside: { '20': 0.5 } });
    expect(result.params).toMatchObject({ nominalHz: 50, bandsMhz: '20' });
  });
});

describe('analyses: renewable profile', () => {
  // 2025-03-30 is the spring-forward day in Berlin: 00Z is 01:00 CET, 01Z is 03:00 CEST.
  const start = Date.UTC(2025, 2, 30, 0);

  it('groups prices by wind and solar share and by local hour across the DST switch', () => {
    const result = renewableProfile({
      area: 'DE-LU',
      timeZone: 'Europe/Berlin',
      price: [series('price.dayAhead', 'DE-LU', 'PT60M', start, [40, 10, -5, 7])],
      windSolar: {
        B16: [series('generation.actual', 'DE-LU', 'PT60M', start, [10, 50, 90], { psrType: 'B16' })],
        B19: [series('generation.actual', 'DE-LU', 'PT60M', start, [0, 0, 0], { psrType: 'B19' })],
      },
      load: [series('load.actual', 'DE-LU', 'PT60M', start, [100, 100, 100])],
    });
    const data = result.data;
    expect(data).toMatchObject({ area: 'DE-LU', timeZone: 'Europe/Berlin', unit: 'EUR/MWh', hours: 3, meanShare: 0.5 });
    expect(data.correlation).toBeCloseTo(-0.982, 3);
    expect(data.buckets.map((b) => [b.from, b.to, b.hours, b.meanPrice])).toEqual([
      [0, 0.2, 1, 40],
      [0.2, 0.4, 0, null],
      [0.4, 0.6, 1, 10],
      [0.6, 0.8, 0, null],
      [0.8, null, 1, -5],
    ]);
    expect(data.buckets[0]?.byHour[1]).toBe(40);
    expect(data.buckets[0]?.byHour[0]).toBeNull();
    // Local 02:00 does not exist on this day; 01Z is 03:00.
    expect(data.buckets[2]?.byHour[3]).toBe(10);
    expect(data.buckets[2]?.byHour[2]).toBeNull();
    expect(data.buckets[4]?.byHour[4]).toBe(-5);
    expect(data.buckets[4]?.hoursByHour[4]).toBe(1);
    expect(result.notes.some((n) => n.includes('B18'))).toBe(true);
    expect(result.notes.some((n) => n.includes('1 priced hour(s)'))).toBe(true);
  });
});

describe('analyses: border capacity', () => {
  const start = Date.UTC(2025, 5, 1, 0);
  const direction = {
    from: 'CZ',
    to: 'DE-LU',
    capacity: [series('capacity.offeredDayAhead', 'CZ', 'PT60M', start, [1000, 1000, 0, 800], { areaTo: 'DE-LU' })],
    exchange: [series('exchange.scheduled', 'CZ', 'PT60M', start, [1000, 500, 0, 800], { areaTo: 'DE-LU' })],
    priceFrom: [series('price.dayAhead', 'CZ', 'PT60M', start, [50, 50, 50, 50])],
    priceTo: [series('price.dayAhead', 'DE-LU', 'PT60M', start, [80, 50, 50, 60])],
  };
  const transmission = (fields: Partial<Outage> & Pick<Outage, 'start' | 'end'>) =>
    outage({ assetKind: 'transmission', area: 'DE-LU', areaTo: 'CZ', ...fields });

  it('counts congested hours, spreads and border outages of the latest revision', () => {
    const outages = [
      transmission({ documentId: 'line', revision: 2, start: start + HOUR / 2, end: start + HOUR + HOUR / 6, licence: CLOSED_LICENCE }),
      transmission({ documentId: 'line', revision: 1, start: start + 3 * HOUR, end: start + 4 * HOUR }),
      transmission({ documentId: 'gone', status: 'cancelled', start: start + 3 * HOUR, end: start + 4 * HOUR }),
    ];
    const result = borderCapacity({ directions: [direction], outages });
    expect(result.data).toEqual({
      threshold: 0.99,
      rows: [
        {
          from: 'CZ',
          to: 'DE-LU',
          hours: 3,
          meanCapacityMw: 933.3,
          meanExchangeMw: 766.7,
          meanUtilisation: 0.8333,
          congestedHours: 2,
          congestedShare: 0.6667,
          meanSpreadCongested: 20,
          meanSpreadUncongested: 0,
          outageHours: 2,
          congestedOutageHours: 1,
        },
      ],
    });
    expect(result.notes).toContain('CZ>DE-LU: 1 hour(s) with zero offered capacity are left out.');
    expect(result.redistributable).toBe(false);
  });

  it('takes a lower threshold', () => {
    const result = borderCapacity({ directions: [direction] }, { threshold: 0.5 });
    expect(result.data.rows[0]).toMatchObject({ congestedHours: 3, meanSpreadUncongested: null, outageHours: 0 });
  });
});

describe('analyses: power margin', () => {
  // 21Z is 23:00 CEST on 31 March; 22Z and 23Z are in April.
  const start = Date.UTC(2025, 2, 31, 21);
  const yearStart = Date.UTC(2024, 11, 31, 23);
  const installed = (psrType: string, mw: number) => [
    series('capacity.installed', 'CZ', 'P1Y', yearStart, [mw], { psrType }),
  ];
  const input = (outages: Outage[]) => ({
    area: 'CZ',
    loadForecast: [series('load.forecastDayAhead', 'CZ', 'PT60M', start, [5000, 6000, 8000])],
    windSolarForecast: {
      B16: [series('generation.forecastWindSolar', 'CZ', 'PT60M', start, [0, 0, 0], { psrType: 'B16' })],
      B19: [series('generation.forecastWindSolar', 'CZ', 'PT60M', start, [500, 1000, 1500], { psrType: 'B19' })],
    },
    installed: { B14: installed('B14', 4000), B02: installed('B02', 3000), B19: installed('B19', 9999) },
    outages,
  });
  const unit = (fields: Partial<Outage> & Pick<Outage, 'start' | 'end'>) =>
    outage({ assetKind: 'production', area: 'CZ', psrType: 'B14', unavailableMw: 1000, ...fields });

  it('computes the margin per month from capacity, outages, wind and solar and load', () => {
    const result = powerMargin(input([unit({ start: start + HOUR + HOUR / 2, end: start + 3 * HOUR })]));
    expect(result.data.outageAssetKind).toBe('production');
    expect(result.data.rows).toEqual([
      {
        area: 'CZ',
        month: '2025-03',
        hours: 1,
        minMarginMw: 2500,
        minAt: '2025-03-31T21:00:00.000Z',
        meanMarginMw: 2500,
        p5MarginMw: 2500,
        negativeHours: 0,
        meanLoadMw: 5000,
        meanDispatchableMw: 7000,
        meanUnavailableMw: 0,
        meanWindSolarMw: 500,
      },
      {
        area: 'CZ',
        month: '2025-04',
        hours: 2,
        minMarginMw: -500,
        minAt: '2025-03-31T23:00:00.000Z',
        meanMarginMw: 500,
        p5MarginMw: -500,
        negativeHours: 1,
        meanLoadMw: 7000,
        meanDispatchableMw: 7000,
        meanUnavailableMw: 750,
        meanWindSolarMw: 1250,
      },
      {
        area: 'CZ',
        month: 'all',
        hours: 3,
        minMarginMw: -500,
        minAt: '2025-03-31T23:00:00.000Z',
        meanMarginMw: 1166.7,
        p5MarginMw: -500,
        negativeHours: 1,
        meanLoadMw: 6333.3,
        meanDispatchableMw: 7000,
        meanUnavailableMw: 500,
        meanWindSolarMw: 1000,
      },
    ]);
    expect(result.notes.some((n) => n.includes('B18'))).toBe(true);
  });

  it('prefers production-unit outages, ignores wind and solar units and notes missing capacities', () => {
    const result = powerMargin(
      input([
        unit({ start, end: start + HOUR, unavailableMw: 100 }),
        unit({ documentId: 'wind', psrType: 'B19', start, end: start + HOUR, unavailableMw: 400 }),
        unit({ documentId: 'blank', start, end: start + HOUR, unavailableMw: null }),
        outage({ assetKind: 'generation', area: 'CZ', documentId: 'gen', psrType: 'B14', unavailableMw: 900, start, end: start + HOUR }),
        unit({ documentId: 'lignite', psrType: 'B04', start, end: start + HOUR, unavailableMw: 700 }),
      ]),
    );
    expect(result.data.rows[0]).toMatchObject({ month: '2025-03', meanUnavailableMw: 100, minMarginMw: 2400 });
    expect(result.notes).toContain(
      'CZ: production-unit outages are used; generation-unit outages are left out to avoid double counting.',
    );
    expect(result.notes).toContain('CZ: 1 outage record(s) publish no unavailable capacity and count as zero.');
    expect(result.notes).toContain('CZ: 1 outage record(s) of type B04 have no installed capacity and are left out.');
  });

  it('counts overlapping records of one unit once, capped at its nominal power', () => {
    const result = powerMargin(
      input([
        // Two documents for the same unit over the first hour: the larger one counts, capped at 600 MW.
        unit({ documentId: 'a', assetId: 'U1', start, end: start + HOUR, unavailableMw: 500, nominalMw: 600 }),
        unit({ documentId: 'b', assetId: 'U1', start: start + HOUR / 2, end: start + HOUR, unavailableMw: 800, nominalMw: 600 }),
        // Another unit adds up.
        unit({ documentId: 'c', assetId: 'U2', start, end: start + HOUR, unavailableMw: 200 }),
      ]),
    );
    // Half an hour at 500 and half an hour at min(800, 600) for U1, plus 200 for U2.
    expect(result.data.rows[0]).toMatchObject({ month: '2025-03', meanUnavailableMw: 750 });
  });

  it('chooses the unit kind per hour and counts a type published later as zero before', () => {
    const result = powerMargin({
      ...input([
        unit({ documentId: 'p', start, end: start + HOUR, unavailableMw: 100 }),
        outage({ assetKind: 'generation', area: 'CZ', documentId: 'g1', psrType: 'B14', unavailableMw: 900, start, end: start + HOUR }),
        outage({ assetKind: 'generation', area: 'CZ', documentId: 'g2', psrType: 'B14', unavailableMw: 300, start: start + HOUR, end: start + 2 * HOUR }),
      ]),
      installed: {
        B14: installed('B14', 4000),
        // Published from April on (22Z), so the March hour has no B02 value.
        B02: [series('capacity.installed', 'CZ', 'P1Y', start + HOUR, [3000])],
      },
    });
    expect(result.data.outageAssetKind).toBe('mixed');
    expect(result.data.rows[0]).toMatchObject({ month: '2025-03', hours: 1, meanDispatchableMw: 4000, meanUnavailableMw: 100 });
    expect(result.data.rows[1]).toMatchObject({ month: '2025-04', hours: 2, meanDispatchableMw: 7000, meanUnavailableMw: 150 });
    expect(result.notes).toContain(
      'CZ: production-unit outages are used in 1 hour(s), generation-unit outages in 1 hour(s) without production-unit outages.',
    );
    expect(result.notes).toContain('CZ: no installed capacity of B02 at or before some hours; it counts as zero there.');
  });

  it('uses generation-unit outages when no production-unit outages are stored, and says when there are none', () => {
    const gen = powerMargin(
      input([outage({ assetKind: 'generation', area: 'CZ', psrType: 'B14', unavailableMw: 900, start, end: start + HOUR })]),
    );
    expect(gen.data.outageAssetKind).toBe('generation');
    expect(gen.data.rows[0]).toMatchObject({ meanUnavailableMw: 900 });
    const none = powerMargin(input([]));
    expect(none.data.outageAssetKind).toBeNull();
    expect(none.notes).toContain('CZ: no unit outages stored; nothing is subtracted for outages.');
  });
});

describe('analyses: registry', () => {
  const start = Date.UTC(2025, 5, 1, 0);
  const range = { start, end: start + 4 * HOUR };
  const price = (area: string, values: number[], opts: SeriesOptions = {}) =>
    series('price.dayAhead', area, 'PT60M', start, values, opts);

  it('lists the seven analyses of the design in order', () => {
    expect(ANALYSES.map((a) => a.name)).toEqual([
      'negative-prices',
      'mtu-spread',
      'neighbour-spreads',
      'frequency',
      'renewable-profile',
      'border-capacity',
      'power-margin',
    ]);
    expect(getAnalysis('frequency')?.title).toBeTruthy();
    expect(getAnalysis('nope')).toBeUndefined();
  });

  it('rejects an unknown analysis, a missing area and missing data', async () => {
    const reader = new MemoryReader([price('CZ', [1, 2, 3, 4])]);
    await expect(runAnalysis(reader, 'nope')).rejects.toThrow(ConfigError);
    await expect(runAnalysis(reader, 'negative-prices')).rejects.toThrow(ConfigError);
    const missing = runAnalysis(reader, 'negative-prices', { areas: ['SK'] });
    await expect(missing).rejects.toThrow(NoDataError);
    await expect(runAnalysis(reader, 'negative-prices', { areas: ['SK'] })).rejects.toThrow(/gridlens fetch/);
    await expect(runAnalysis(reader, 'renewable-profile', { areas: ['CZ', 'SK'] })).rejects.toThrow(ConfigError);
    await expect(runAnalysis(reader, 'border-capacity', { areas: ['CZ'], threshold: 2 })).rejects.toThrow(ConfigError);
  });

  it('runs negative-prices from the store, preferring entsoe over another source', async () => {
    const reader = new MemoryReader([
      price('CZ', [-1, 2, 3, 4]),
      price('CZ', [-1, -2, -3, -4], { source: 'energycharts' }),
      series('load.actual', 'CZ', 'PT60M', start, [10, 10, 10, 10]),
    ]);
    const result = await runAnalysis(reader, 'negative-prices', { areas: ['CZ'], range });
    expect(result.data).toMatchObject({ rows: [{ area: 'CZ', negativeHours: 1 }] });
    expect(result.inputs.every((i) => i.source === 'entsoe')).toBe(true);
    expect(result.notes.some((n) => n.includes('energycharts'))).toBe(true);
    expect(result.range).toEqual({ start: '2025-06-01T00:00:00.000Z', end: '2025-06-01T04:00:00.000Z' });
    const tables = getAnalysis('negative-prices')?.tables(result) ?? [];
    expect(tables[0]?.rows[0]?.[0]).toBe('CZ');
    expect(tables[0]?.rows[0]?.[5]).toBe('25.0%');
    // An explicit source wins.
    const other = await runAnalysis(reader, 'negative-prices', { areas: ['CZ'], source: 'energycharts' });
    expect(other.data).toMatchObject({ rows: [{ negativeHours: 4 }] });
  });

  it('says when a result combines several sources', async () => {
    const reader = new MemoryReader([price('CZ', [-1, 2, 3, 4]), price('SK', [1, 2, 3, 4], { source: 'energycharts' })]);
    const result = await runAnalysis(reader, 'negative-prices', { areas: ['CZ', 'SK'], range });
    expect(result.notes).toContain(
      'The result combines data from several sources (energycharts, entsoe); choose one with --source.',
    );
  });

  it('runs frequency for the default synchronous areas and notes the missing ones', async () => {
    const reader = new MemoryReader([series('frequency', 'CE', 'PT15M', start, [50, 50.01])]);
    const result = await runAnalysis(reader, 'frequency');
    expect(result.data).toMatchObject({ areas: [{ area: 'CE', samples: 2 }] });
    expect(result.notes.filter((n) => n.includes('left out'))).toHaveLength(2);
    await expect(runAnalysis(new MemoryReader([]), 'frequency')).rejects.toThrow(NoDataError);
  });

  it('runs neighbour-spreads for the neighbours with prices', async () => {
    const reader = new MemoryReader([
      price('CZ', [50, 50]),
      price('DE-LU', [60, 40]),
      price('PL', [50, 50]),
      series('flow.physical', 'CZ', 'PT60M', start, [10, 10], { areaTo: 'DE-LU' }),
    ]);
    const result = await runAnalysis(reader, 'neighbour-spreads', { areas: ['CZ'] });
    expect((result.data as { rows: { areaTo: string }[] }).rows.map((r) => r.areaTo)).toEqual(['DE-LU', 'PL']);
    // --area-to equal to --area is not a border.
    await expect(runAnalysis(reader, 'neighbour-spreads', { areas: ['CZ'], areaTo: 'CZ' })).rejects.toThrow(/neighbour/);
    await expect(runAnalysis(new MemoryReader([price('CZ', [1])]), 'neighbour-spreads', { areas: ['CZ'] })).rejects.toThrow(
      /neighbour/,
    );
  });

  it('runs border-capacity in both directions with outages from the store', async () => {
    const reader = new MemoryReader(
      [
        series('capacity.offeredDayAhead', 'CZ', 'PT60M', start, [100, 100], { areaTo: 'DE-LU' }),
        series('exchange.scheduled', 'CZ', 'PT60M', start, [100, 50], { areaTo: 'DE-LU' }),
        series('capacity.offeredDayAhead', 'DE-LU', 'PT60M', start, [200, 200], { areaTo: 'CZ' }),
        series('exchange.scheduled', 'DE-LU', 'PT60M', start, [0, 0], { areaTo: 'CZ' }),
        price('CZ', [50, 50]),
        price('DE-LU', [60, 50]),
      ],
      [outage({ assetKind: 'transmission', area: 'CZ', areaTo: 'DE-LU', start, end: start + HOUR })],
    );
    const result = await runAnalysis(reader, 'border-capacity', { areas: ['CZ'] });
    expect(result.data).toMatchObject({
      rows: [
        { from: 'CZ', to: 'DE-LU', congestedHours: 1, outageHours: 1, congestedOutageHours: 1 },
        { from: 'DE-LU', to: 'CZ', congestedHours: 0, outageHours: 1 },
      ],
    });
    const plain = await runAnalysis(seriesOnly(reader), 'border-capacity', { areas: ['CZ'], areaTo: 'DE-LU' });
    expect(plain.notes).toContain('This store reader cannot read outages; border outages are not shown.');
    await expect(runAnalysis(new MemoryReader([]), 'border-capacity', { areas: ['CZ'], areaTo: 'SK' })).rejects.toThrow(
      NoDataError,
    );
  });

  it('runs mtu-spread, renewable-profile and power-margin and renders their tables', async () => {
    const reader = new MemoryReader(
      [
        price('CZ', [10, 20, 30, 40]),
        series('load.actual', 'CZ', 'PT60M', start, [100, 100, 100, 100]),
        series('generation.actual', 'CZ', 'PT60M', start, [10, 30, 50, 90], { psrType: 'B16' }),
        series('load.forecastDayAhead', 'CZ', 'PT60M', start, [100, 100, 100, 100]),
        series('generation.forecastWindSolar', 'CZ', 'PT60M', start, [10, 10, 10, 10], { psrType: 'B16' }),
        series('capacity.installed', 'CZ', 'P1Y', Date.UTC(2024, 11, 31, 23), [500], { psrType: 'B14' }),
        series('capacity.installed', 'CZ', 'P1Y', Date.UTC(2024, 11, 31, 23), [700], { psrType: 'B16' }),
      ],
      [outage({ assetKind: 'production', area: 'CZ', psrType: 'B14', unavailableMw: 200, start, end: start + HOUR })],
    );
    for (const name of ['mtu-spread', 'renewable-profile', 'power-margin']) {
      const result = await runAnalysis(reader, name, { areas: ['CZ'], range });
      const tables = getAnalysis(name)?.tables(result) ?? [];
      expect(tables.length, name).toBeGreaterThan(0);
      for (const t of tables) for (const row of t.rows) expect(row).toHaveLength(t.header.length);
    }
    const margin = await runAnalysis(reader, 'power-margin', { areas: ['CZ'], range });
    // 500 MW of B14 minus 200 MW out in the first hour, plus 10 MW of solar, minus 100 MW of load.
    expect(margin.data).toMatchObject({ rows: [{ month: '2025-06', hours: 4, minMarginMw: 210, meanDispatchableMw: 500 }] });
    await expect(
      runAnalysis(new MemoryReader([series('load.forecastDayAhead', 'CZ', 'PT60M', start, [1])]), 'power-margin', {
        areas: ['CZ'],
      }),
    ).rejects.toThrow(/capacity\.installed/);
  });
});
