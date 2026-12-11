// The queries the dashboard sample is made of: keyless sources with an open licence, a few days around the autumn
// clock change of 26 October 2025 (a 25-hour delivery day), and German day-ahead prices from the end of September,
// so the sample also crosses the PT60M -> PT15M resolution change of 1 October 2025.
import { neighbours } from '../../dist/index.js';

const START = '2025-10-24T00:00:00.000Z';
const END = '2025-10-28T00:00:00.000Z';
const PRICE_START = '2025-09-29T00:00:00.000Z';

const EC_COUNTRIES = ['AT', 'BE', 'CH', 'CZ', 'DE-LU', 'FR', 'NL', 'PL'];
const EC_PRICE_ZONES = ['AT', 'BE', 'CH', 'CZ', 'DK1', 'DK2', 'FR', 'NL', 'NO2', 'PL', 'SE3', 'SE4'];

const q = (source, metric, area, extra = {}) => ({ source, metric, area, start: START, end: END, ...extra });

export const SAMPLE_QUERIES = [
  q('energy-charts', 'price.dayAhead', 'DE-LU', { start: PRICE_START }),
  ...EC_PRICE_ZONES.map((area) => q('energy-charts', 'price.dayAhead', area)),
  ...EC_COUNTRIES.flatMap((area) => [
    q('energy-charts', 'generation.actual', area),
    q('energy-charts', 'load.actual', area),
    ...neighbours(area).map((areaTo) => q('energy-charts', 'flow.physical', area, { areaTo })),
  ]),
  q('energy-charts', 'frequency', 'CE', { start: '2025-10-27T10:00:00.000Z', end: '2025-10-27T11:00:00.000Z' }),
  q('odre', 'load.actual', 'FR'),
  q('odre', 'load.forecastDayAhead', 'FR'),
  q('odre', 'generation.actual', 'FR'),
  ...['DK1', 'DK2'].flatMap((area) => [
    q('energinet', 'generation.actual', area),
    ...neighbours(area).map((areaTo) => q('energinet', 'flow.physical', area, { areaTo })),
  ]),
  q('neso', 'load.actual', 'GB'),
  q('neso', 'generation.actual', 'GB'),
  q('neso', 'frequency', 'GB', { start: '2025-10-27T10:00:00.000Z', end: '2025-10-27T11:00:00.000Z' }),
];
