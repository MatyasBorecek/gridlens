import { describe, expect, it } from 'vitest';
import { parseSeriesFile, parseSeriesMeta, type ParsedSeries } from '../src/data/parse.js';
import {
  clip,
  coverage,
  energyMWh,
  flowLines,
  groupByLogicalKey,
  histogram,
  mergeSegments,
  periodEnd,
  priceHeatMap,
  stackGeneration,
  stepPoints,
  valueAt,
  weightedMean,
  type Period,
} from '../src/data/prepare.js';
import { netPosition } from '../src/data/view.js';
import { range, seriesFile, type SeriesSpec } from './helpers.js';

const H = 3_600_000;
const Q = 15 * 60_000;
const at = (iso: string): number => Date.parse(iso);

function parsed(spec: SeriesSpec): ParsedSeries {
  const body = seriesFile(spec);
  return parseSeriesFile(body, parseSeriesMeta(body)!);
}

describe('periods and resolutions', () => {
  it('gives every period its real length', () => {
    expect(periodEnd(at('2025-10-25T22:00:00Z'), 'PT15M') - at('2025-10-25T22:00:00Z')).toBe(Q);
    expect(periodEnd(0, 'PT30M')).toBe(30 * 60_000);
    // P1D follows the CET calendar: the 26 October delivery day is 25 hours long.
    expect(periodEnd(at('2025-10-25T22:00:00Z'), 'P1D') - at('2025-10-25T22:00:00Z')).toBe(25 * H);
    expect(periodEnd(0, 'nonsense')).toBe(H);
  });

  it('joins a PT60M segment and a PT15M segment across the 1 October 2025 switch', () => {
    const hourly = parsed({ metric: 'price.dayAhead', area: 'DE-LU', start: '2025-09-30T18:00:00Z', values: [10, 20, 30, 40] });
    const quarter = parsed({ metric: 'price.dayAhead', area: 'DE-LU', resolution: 'PT15M', start: '2025-09-30T22:00:00Z', values: range(8, (i) => 100 + i) });
    const groups = groupByLogicalKey([quarter, hourly]);
    expect(groups.size).toBe(1);
    const periods = mergeSegments([...groups.values()][0]!);
    expect(periods).toHaveLength(4 + 8);
    expect(periods[3]).toEqual({ t: at('2025-09-30T21:00:00Z'), end: at('2025-09-30T22:00:00Z'), v: 40 });
    expect(periods[4]!.end - periods[4]!.t).toBe(Q);
    expect(periods.map((p) => p.end - p.t).reduce((a, b) => a + b, 0)).toBe(6 * H);
    // Hourly mean 25 over 4 h, quarter-hour mean 103.5 over 2 h.
    expect(weightedMean(periods)).toBeCloseTo((25 * 4 + 103.5 * 2) / 6, 9);
  });

  it('keeps the finer resolution where an hourly and a quarter-hourly segment overlap', () => {
    const hourly = parsed({ metric: 'price.dayAhead', area: 'DE-LU', start: '2025-10-01T00:00:00Z', values: [1, 2] });
    const quarter = parsed({ metric: 'price.dayAhead', area: 'DE-LU', resolution: 'PT15M', start: '2025-10-01T00:00:00Z', values: [5, 6, 7, 8] });
    const periods = mergeSegments([hourly, quarter]);
    expect(periods.map((p) => p.v)).toEqual([5, 6, 7, 8, 2]);
    expect(periods.every((p, i) => i === 0 || p.t >= periods[i - 1]!.end)).toBe(true);
  });

  it('keeps the finer resolution even where the coarse period starts earlier', () => {
    const hourly = parsed({ metric: 'price.dayAhead', area: 'DE-LU', start: '2025-10-01T00:00:00Z', values: [1, 2] });
    const quarter = parsed({ metric: 'price.dayAhead', area: 'DE-LU', resolution: 'PT15M', start: '2025-10-01T00:15:00Z', values: [5, 6, 7] });
    const periods = mergeSegments([hourly, quarter]);
    // The first hour loses to the quarter-hours it overlaps; the second hour has no finer data and stays.
    expect(periods.map((p) => p.v)).toEqual([5, 6, 7, 2]);
    expect(periods[0]!.t).toBe(at('2025-10-01T00:15:00Z'));
  });

  it('counts only the part of a period inside the range as energy', () => {
    const periods = mergeSegments([parsed({ metric: 'load.actual', area: 'DE-LU', start: '2025-10-25T00:00:00Z', values: [100, 200] })]);
    expect(energyMWh(periods, { start: at('2025-10-25T00:30:00Z'), end: at('2025-10-25T01:15:00Z') })).toBe(50 + 50);
  });

  it('clips to the range and measures coverage and energy', () => {
    const periods = mergeSegments([parsed({ metric: 'load.actual', area: 'DE-LU', start: '2025-10-25T00:00:00Z', values: [100, null, 300, 400] })]);
    const r = { start: at('2025-10-25T01:00:00Z'), end: at('2025-10-25T05:00:00Z') };
    expect(clip(periods, r).map((p) => p.v)).toEqual([null, 300, 400]);
    expect(coverage(clip(periods, r), r)).toBe(0.5);
    expect(energyMWh(periods)).toBe(800);
    expect(valueAt(periods, at('2025-10-25T02:30:00Z'))).toBe(300);
    expect(valueAt(periods, at('2025-10-25T09:00:00Z'))).toBeNull();
  });
});

describe('stepPoints', () => {
  it('holds each value to the period end and breaks the line at a gap', () => {
    const periods: Period[] = [
      { t: 0, end: H, v: 1 },
      { t: H, end: 2 * H, v: 2 },
      { t: 4 * H, end: 5 * H, v: 3 },
    ];
    expect(stepPoints(periods)).toEqual([
      [0, 1, 0],
      [H, 2, H],
      [2 * H, 2, H],
      [2 * H, null, 2 * H],
      [4 * H, 3, 4 * H],
      [5 * H, 3, 4 * H],
    ]);
  });

  it('returns nothing for no periods', () => {
    expect(stepPoints([])).toEqual([]);
  });
});

describe('priceHeatMap', () => {
  const qh = (start: string, n: number, f: (i: number) => number): Period[] =>
    range(n, (i) => ({ t: at(start) + i * Q, end: at(start) + (i + 1) * Q, v: f(i) }));

  it('fills 100 quarter-hours of the 25-hour day into 24 hour cells, with both 02:00 hours in one cell', () => {
    // 26 Oct 2025 starts at 22:00 UTC on the 25th; quarter-hour i belongs to UTC hour floor(i / 4).
    const periods = qh('2025-10-25T22:00:00Z', 100, (i) => Math.floor(i / 4));
    const heat = priceHeatMap(periods, ['2025-10-26']);
    expect(heat.cells).toHaveLength(24);
    expect(heat.doubled).toEqual(['2025-10-26']);
    expect(heat.skipped).toEqual([]);
    const cell = (h: number): number | null => heat.cells.find((c) => c[0] === h)![2];
    expect(cell(0)).toBe(0);
    expect(cell(1)).toBe(1);
    // The UTC hours 00:00 (02:00 CEST) and 01:00 (02:00 CET) are UTC hour index 2 and 3 of the day.
    expect(cell(2)).toBe(2.5);
    expect(cell(3)).toBe(4);
    expect(cell(23)).toBe(24);
    expect(heat.min).toBe(0);
    expect(heat.max).toBe(24);
  });

  it('fills 92 quarter-hours of the 23-hour day and leaves the missing 02:00 empty', () => {
    const periods = qh('2025-03-29T23:00:00Z', 92, (i) => Math.floor(i / 4));
    const heat = priceHeatMap(periods, ['2025-03-30']);
    expect(heat.skipped).toEqual(['2025-03-30']);
    const values = heat.cells.map((c) => c[2]);
    expect(values[2]).toBeNull();
    expect(values.filter((v) => v !== null)).toHaveLength(23);
    expect(values[3]).toBe(2);
    expect(values[23]).toBe(22);
  });

  it('places hourly prices on a normal day, one row per day', () => {
    const periods = range(48, (i) => ({ t: at('2025-10-23T22:00:00Z') + i * H, end: at('2025-10-23T22:00:00Z') + (i + 1) * H, v: i }));
    const heat = priceHeatMap(periods, ['2025-10-24', '2025-10-25']);
    expect(heat.cells).toHaveLength(48);
    expect(heat.cells[24]).toEqual([0, 1, 24]);
    expect(heat.doubled).toEqual([]);
  });

  it('does not flag a DST day without data', () => {
    expect(priceHeatMap([], ['2025-10-26']).doubled).toEqual([]);
  });
});

describe('stackGeneration', () => {
  it('aligns layers of different resolutions and orders them baseload first', () => {
    const solar: Period[] = range(4, (i) => ({ t: i * Q, end: (i + 1) * Q, v: 10 * i }));
    const nuclear: Period[] = [{ t: 0, end: H, v: 500 }];
    const stack = stackGeneration(
      new Map([
        ['B16', solar],
        ['B14', nuclear],
        ['B19', [{ t: 0, end: H, v: null }]],
      ]),
    );
    expect(stack.times).toEqual([0, Q, 2 * Q, 3 * Q]);
    expect(stack.layers.map((l) => l.psrType)).toEqual(['B14', 'B16']);
    expect(stack.layers[0]!.values).toEqual([500, 500, 500, 500]);
    expect(stack.layers[1]!.renewable).toBe(true);
    expect(stack.layers[1]!.energyMWh).toBe(15);
    // The last period ends with the hourly nuclear value, not one quarter-hour after the last start.
    expect(stack.end).toBe(H);
  });
});

describe('histogram', () => {
  it('bins frequency samples in 10 mHz steps without float noise', () => {
    const h = histogram([49.99, 49.995, 50, 50.001, 50.019, null, Number.NaN]);
    expect(h.total).toBe(5);
    expect(h.bins.map((b) => [b.from, b.count])).toEqual([
      [49.99, 2],
      [50, 2],
      [50.01, 1],
    ]);
    expect(h.min).toBe(49.99);
  });

  it('widens bins to stay under the limit', () => {
    const h = histogram(range(1000, (i) => 49 + i * 0.002), 0.01, 60);
    expect(h.bins.length).toBeLessThanOrEqual(60);
    expect(h.width).toBeCloseTo(0.04, 9);
    expect(h.bins.reduce((n, b) => n + b.count, 0)).toBe(1000);
  });

  it('is empty without values', () => {
    expect(histogram([null])).toMatchObject({ total: 0, bins: [], mean: null });
  });
});

describe('flows', () => {
  const R = { start: at('2025-10-25T00:00:00Z'), end: at('2025-10-25T04:00:00Z') };
  const flow = (area: string, areaTo: string, values: (number | null)[], source = 'energy-charts'): ParsedSeries =>
    parsed({ source, metric: 'flow.physical', area, areaTo, start: '2025-10-25T00:00:00Z', values });

  it('orients every border away from the zone and negates series published the other way', () => {
    const groups = groupByLogicalKey([flow('DE-LU', 'FR', [100, 100, -50, -50]), flow('PL', 'DE-LU', [200, 200, 200, 200])]);
    const lines = flowLines('DE-LU', groups, R);
    expect(lines.map((l) => [l.neighbour, l.reversed, l.meanMw])).toEqual([
      ['FR', false, 25],
      ['PL', true, -200],
    ]);
    expect(lines[0]!.exportMWh).toBe(200);
    expect(lines[0]!.importMWh).toBe(100);
  });

  it('prefers the series published from the zone over a reversed one', () => {
    const groups = groupByLogicalKey([flow('FR', 'DE-LU', [1, 1, 1, 1], 'a'), flow('DE-LU', 'FR', [5, 5, null, null], 'b')]);
    const lines = flowLines('DE-LU', groups, R);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ source: 'b', reversed: false });
  });

  it('leaves the net position empty where any border has no value', () => {
    const groups = groupByLogicalKey([flow('DE-LU', 'FR', [100, null, 100, 100]), flow('DE-LU', 'PL', [10, 10, 10])]);
    const net = netPosition(flowLines('DE-LU', groups, R));
    expect(net.map((p) => p.v)).toEqual([110, null, 110, null]);
    expect(net[0]!.end - net[0]!.t).toBe(H);
  });
});
