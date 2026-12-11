import { describe, expect, it } from 'vitest';
import {
  LicenceError,
  ParseError,
  UNKNOWN_LICENCE,
  aggregationForUnit,
  assertRedistributable,
  isRedistributable,
  assertValidSeries,
  deliveryDay,
  findGaps,
  getMetric,
  isMetricId,
  isUnitForMetric,
  mergeSeries,
  resample,
  seriesKey,
  sliceSeries,
  validateSeries,
  type Point,
  type Series,
} from '../src/core/index.js';
import { ENTSOE_TP_LICENCE } from '../src/sources/index.js';

const H = 3_600_000;
const Q = 900_000;
const T0 = Date.parse('2025-01-01T00:00:00Z');

function series(points: Point[], over: Partial<Series> = {}): Series {
  return {
    source: 'entsoe',
    metric: 'price.dayAhead',
    area: 'CZ',
    resolution: 'PT60M',
    unit: 'EUR/MWh',
    licence: ENTSOE_TP_LICENCE,
    points,
    ...over,
  };
}

const hourly = (values: (number | null)[], start = T0): Point[] => values.map((v, i) => ({ t: start + i * H, v }));

describe('validateSeries', () => {
  it('accepts a valid series', () => {
    expect(validateSeries(series(hourly([1, 2, null, 4])))).toEqual([]);
    expect(() => assertValidSeries(series([]))).not.toThrow();
  });

  it('reports broken points', () => {
    const issues = validateSeries(
      series([
        { t: T0, v: 1 },
        { t: T0, v: 2 },
        { t: T0 - H, v: 3 },
        { t: T0 + 1.5, v: 4 },
        { t: T0 + 2 * H, v: Number.NaN },
        { t: T0 + 2 * H + Q, v: 5 },
      ]),
    );
    expect(issues.join('\n')).toMatch(/duplicate/);
    expect(issues.join('\n')).toMatch(/not sorted/);
    expect(issues.join('\n')).toMatch(/not an integer/);
    expect(issues.join('\n')).toMatch(/finite/);
    expect(issues.join('\n')).toMatch(/grid/);
  });

  it('checks unit, areaTo and licence', () => {
    expect(validateSeries(series([], { unit: 'MW' }))[0]).toMatch(/unit/);
    expect(validateSeries(series([], { metric: 'flow.physical', unit: 'MW' }))[0]).toMatch(/areaTo/);
    expect(validateSeries(series([], { metric: 'flow.physical', unit: 'MW', areaTo: 'DE-LU' }))).toEqual([]);
    expect(validateSeries(series([], { areaTo: 'DE-LU' }))[0]).toMatch(/not directional/);
    const noFlag = { id: 'X', attribution: '' } as unknown as Series['licence'];
    expect(validateSeries(series([], { licence: noFlag }))[0]).toMatch(/licence/);
    expect(() => assertValidSeries(series([], { area: '' }))).toThrow(ParseError);
  });

  it('reports a malformed source, unknown metric and unknown resolution', () => {
    const bad = series([], { source: 'Not An Id' as never, metric: 'y' as never, resolution: 'PT7M' as never });
    expect(validateSeries(bad)).toHaveLength(3);
  });

  it('requires registered zone codes, or a synchronous area for frequency', () => {
    expect(validateSeries(series([], { area: 'XX' }))[0]).toMatch(/not a registered zone/);
    expect(validateSeries(series([], { area: 'cz' }))[0]).toMatch(/not a registered zone/);
    expect(validateSeries(series([], { area: '10YCZ-CEPS-----N' }))[0]).toMatch(/not a registered zone/);
    const flow = { metric: 'flow.physical', unit: 'MW' } as const;
    expect(validateSeries(series([], { ...flow, areaTo: 'XX' }))[0]).toMatch(/areaTo "XX"/);
    const freq = { metric: 'frequency', unit: 'Hz', resolution: 'PT1S' } as const;
    expect(validateSeries(series([], { ...freq, area: 'NORDIC' }))).toEqual([]);
    expect(validateSeries(series([], { ...freq, area: 'CZ' }))[0]).toMatch(/not a synchronous area/);
  });

  it('checks psrType through the metric shape', () => {
    const gen = { metric: 'generation.actual', unit: 'MW' } as const;
    expect(validateSeries(series([], { ...gen, psrType: 'B16' }))).toEqual([]);
    expect(validateSeries(series([], { ...gen, psrType: 'B99' }))[0]).toMatch(/B01\.\.B25/);
    expect(validateSeries(series([], { psrType: 'B16' }))[0]).toMatch(/not split by production type/);
  });

  it('puts fixed resolutions on the absolute grid', () => {
    expect(validateSeries(series(hourly([1, 2], T0 + Q)))[0]).toMatch(/PT60M grid/);
    expect(validateSeries(series([{ t: T0 + Q, v: 1 }], { resolution: 'PT15M' }))).toEqual([]);
  });

  it('puts calendar resolutions on a period start in the CET calendar or the area zone', () => {
    const cetDay = Date.parse('2024-12-31T23:00:00Z');
    const yearly = { metric: 'capacity.installed', unit: 'MW', resolution: 'P1Y' } as const;
    expect(validateSeries(series([{ t: cetDay, v: 1 }], yearly))).toEqual([]);
    expect(validateSeries(series([{ t: T0, v: 1 }], yearly))[0]).toMatch(/start of a P1Y period/);
    const monthly = { resolution: 'P1M', area: 'FI' } as const;
    const helsinkiMonth = Date.parse('2025-01-31T22:00:00Z');
    expect(validateSeries(series([{ t: helsinkiMonth, v: 1 }], monthly))).toEqual([]);
    expect(validateSeries(series([{ t: helsinkiMonth, v: 1 }], { ...monthly, area: 'CZ' }))[0]).toMatch(/P1M/);
    const dstDay = Date.parse('2025-03-29T23:00:00Z');
    expect(validateSeries(series([{ t: dstDay, v: 1 }, { t: dstDay + 23 * H, v: 2 }], { resolution: 'P1D' })))
      .toEqual([]);
  });
});

describe('mergeSeries', () => {
  it('lets the later fetch win, including nulls', () => {
    const merged = mergeSeries(series(hourly([1, 2, 3])), series(hourly([null, 20], T0 + H)));
    expect(merged.points).toEqual(hourly([1, null, 20]));
  });

  it('refuses different series, so a resolution change stays two series', () => {
    const before = series(hourly([1, 2]));
    const after = series([{ t: T0 + 2 * H, v: 3 }], { resolution: 'PT15M' });
    expect(() => mergeSeries(before, after)).toThrow(RangeError);
    expect(seriesKey(before)).not.toBe(seriesKey(after));
    expect(() => mergeSeries(before, series([], { unit: 'GBP/MWh' }))).toThrow(/unit/);
  });
});

describe('sliceSeries', () => {
  it('keeps the half-open interval', () => {
    const s = series(hourly([1, 2, 3, 4]));
    expect(sliceSeries(s, T0 + H, T0 + 3 * H).points).toEqual(hourly([2, 3], T0 + H));
    expect(sliceSeries(s, T0, T0).points).toEqual([]);
    expect(() => sliceSeries(s, T0 + H, T0)).toThrow(RangeError);
  });
});

describe('resample', () => {
  it('averages prices from PT15M to PT60M', () => {
    const s = series([10, 20, 30, 40, 50, null, null, null].map((v, i) => ({ t: T0 + i * Q, v })), { resolution: 'PT15M' });
    const r = resample(s, 'PT60M');
    expect(r.resolution).toBe('PT60M');
    expect(r.points).toEqual([
      { t: T0, v: 25 },
      { t: T0 + H, v: 50 },
    ]);
  });

  it('sums energy and gives null for an all-null bucket', () => {
    const s = series([1, 2, 3, 4, null, null, null, null].map((v, i) => ({ t: T0 + i * Q, v })), {
      metric: 'capacity.installed',
      unit: 'MW',
      resolution: 'PT15M',
    });
    expect(resample({ ...s, unit: 'MWh' } as Series, 'PT60M').points).toEqual([
      { t: T0, v: 10 },
      { t: T0 + H, v: null },
    ]);
    expect(resample(s, 'PT60M', { aggregation: 'sum' }).points[0]?.v).toBe(10);
  });

  it('buckets calendar days by the CET delivery day, also on a 25-hour day', () => {
    const day = deliveryDay('2025-10-26');
    const points = Array.from({ length: 26 }, (_, i) => ({ t: day.start + i * H, v: i < 25 ? 1 : 100 }));
    const r = resample(series(points), 'P1D');
    expect(r.points).toEqual([
      { t: day.start, v: 1 },
      { t: day.end, v: 100 },
    ]);
  });

  it('returns a copy for the same resolution and refuses upsampling or uneven ratios', () => {
    const s = series(hourly([1]));
    const same = resample(s, 'PT60M');
    expect(same.points).toEqual(s.points);
    expect(same.points[0]).not.toBe(s.points[0]);
    expect(() => resample(s, 'PT15M')).toThrow(RangeError);
    expect(() => resample(series([], { resolution: 'PT3M' }), 'PT5M')).toThrow(/multiple/);
  });
});

describe('findGaps', () => {
  it('finds missing and null periods inside a range', () => {
    const s = series([
      { t: T0 + H, v: 1 },
      { t: T0 + 2 * H, v: null },
      { t: T0 + 4 * H, v: 2 },
    ]);
    expect(findGaps(s, { start: T0, end: T0 + 6 * H })).toEqual([
      { start: T0, end: T0 + H },
      { start: T0 + 2 * H, end: T0 + 4 * H },
      { start: T0 + 5 * H, end: T0 + 6 * H },
    ]);
  });

  it('defaults to the span of the points and handles empty series', () => {
    expect(findGaps(series(hourly([1, 2, 3])))).toEqual([]);
    expect(findGaps(series([]))).toEqual([]);
    expect(findGaps(series([]), { start: T0, end: T0 + H })).toEqual([{ start: T0, end: T0 + H }]);
    expect(() => findGaps(series([]), { start: T0 + H, end: T0 })).toThrow(RangeError);
  });

  it('steps calendar days in local time across DST', () => {
    const d1 = deliveryDay('2025-10-25');
    const d3 = deliveryDay('2025-10-27');
    const s = series([{ t: d1.start, v: 1 }, { t: d3.start, v: 1 }], { resolution: 'P1D' });
    expect(findGaps(s)).toEqual([{ start: d1.end, end: d3.start }]);
  });
});

describe('metrics and licences', () => {
  it('describes metrics', () => {
    expect(isMetricId('frequency')).toBe(true);
    expect(isMetricId('toString')).toBe(false);
    expect(getMetric('flow.physical').directional).toBe(true);
    expect(isUnitForMetric('price.dayAhead', 'GBP/MWh')).toBe(true);
    expect(isUnitForMetric('frequency', 'MW')).toBe(false);
    expect(aggregationForUnit('MWh')).toBe('sum');
    expect(aggregationForUnit('MW')).toBe('mean');
  });

  it('refuses non-redistributable licences', () => {
    expect(() => assertRedistributable(UNKNOWN_LICENCE)).toThrow(LicenceError);
    expect(() => assertRedistributable(ENTSOE_TP_LICENCE, 'CZ prices')).toThrow(/CZ prices/);
    expect(() => assertRedistributable({ id: 'CC-BY-4.0', attribution: 'x', redistributable: true })).not.toThrow();
  });

  it('licence gate: a set is redistributable only when it is not empty and every licence is', () => {
    const open = { id: 'CC-BY-4.0', attribution: 'x', redistributable: true };
    expect(isRedistributable([open, { ...open, id: 'CC0-1.0' }])).toBe(true);
    expect(isRedistributable([open, ENTSOE_TP_LICENCE])).toBe(false);
    expect(isRedistributable([UNKNOWN_LICENCE])).toBe(false);
    expect(isRedistributable([])).toBe(false);
    expect(isRedistributable(new Set([open]))).toBe(true);
  });
});

describe('resolution change PT60M -> PT15M', () => {
  // The SDAC switched to 15-minute products from delivery day 1 Oct 2025 (00:00 CEST = 22:00 UTC the day before).
  const SWITCH = Date.parse('2025-09-30T22:00:00Z');
  const before = series(hourly(Array.from({ length: 24 }, () => 40), SWITCH - 24 * H), { unit: 'MW', metric: 'load.actual' });
  const after = series(
    Array.from({ length: 96 }, (_, i) => ({ t: SWITCH + i * Q, v: i < 4 ? null : 10 })),
    { unit: 'MW', metric: 'load.actual', resolution: 'PT15M' },
  );

  it('keeps the two resolutions as separate series that resample to the same daily grid', () => {
    expect(seriesKey(before)).not.toBe(seriesKey(after));
    expect(() => mergeSeries(before, after)).toThrow(RangeError);
    const d1 = resample(before, 'P1D', { aggregation: 'sum' });
    const d2 = resample(after, 'P1D', { aggregation: 'sum' });
    expect(d1.points).toEqual([{ t: deliveryDay('2025-09-30').start, v: 960 }]);
    expect(d2.points).toEqual([{ t: deliveryDay('2025-10-01').start, v: 920 }]);
    expect(resample(after, 'PT60M', { aggregation: 'mean' }).points.slice(0, 2)).toEqual([
      { t: SWITCH, v: null },
      { t: SWITCH + H, v: 10 },
    ]);
  });

  it('finds gaps per segment at its own resolution', () => {
    expect(findGaps(before)).toEqual([]);
    expect(findGaps(after)).toEqual([{ start: SWITCH, end: SWITCH + H }]);
    expect(findGaps(after, { start: SWITCH + H, end: SWITCH + 25 * H })).toEqual([{ start: SWITCH + 24 * H, end: SWITCH + 25 * H }]);
  });

  it('rejects quarter-hour points inside a PT60M series', () => {
    const mixed = series([...before.points, { t: SWITCH + Q, v: 1 }], { unit: 'MW', metric: 'load.actual' });
    expect(validateSeries(mixed).join('\n')).toMatch(/PT60M/);
    expect(validateSeries(after)).toEqual([]);
  });

  it('resamples the 92 quarter-hours of the spring DST day into one delivery day', () => {
    const day = deliveryDay('2025-03-30');
    const pts = Array.from({ length: 92 }, (_, i) => ({ t: day.start + i * Q, v: 1 }));
    expect(pts[91]!.t + Q).toBe(day.end);
    const s = series(pts, { unit: 'MW', metric: 'load.actual', resolution: 'PT15M' });
    expect(validateSeries(s)).toEqual([]);
    expect(resample(s, 'P1D', { aggregation: 'sum' }).points).toEqual([{ t: day.start, v: 92 }]);
    expect(findGaps(s)).toEqual([]);
  });
});

describe('mergeSeries with unsorted, overlapping input', () => {
  it('sorts the result and lets the update win on overlap', () => {
    const base = series([{ t: T0 + 2 * H, v: 3 }, { t: T0, v: 1 }, { t: T0 + H, v: 2 }]);
    const update = series([{ t: T0 + 3 * H, v: 40 }, { t: T0 + H, v: 20 }]);
    expect(mergeSeries(base, update).points).toEqual([
      { t: T0, v: 1 },
      { t: T0 + H, v: 20 },
      { t: T0 + 2 * H, v: 3 },
      { t: T0 + 3 * H, v: 40 },
    ]);
  });
});
