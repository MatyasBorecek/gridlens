/** Metrics (design §4.3). Every series measures exactly one metric in one unit. */

export type Unit = 'EUR/MWh' | 'GBP/MWh' | 'MW' | 'MWh' | 'Hz' | '%';

/** How values combine when a series is downsampled: mean for prices, power and frequency, sum for energy. */
export type Aggregation = 'mean' | 'sum';

export interface MetricInfo {
  /** Units a series of this metric may carry; the first one is the usual one. */
  units: readonly Unit[];
  description: string;
  /** True for flows and exchanges, which go from `area` to `areaTo`. */
  directional: boolean;
  /** True when `area` is a synchronous area (`CE`, `NORDIC`, `GB`, `IE`) rather than a bidding zone. */
  syncAreaScoped: boolean;
  /** True when series are split by ENTSO-E production type (`psrType`); only these metrics take a `psrType`. */
  byPsrType: boolean;
}

export const METRICS = {
  'price.dayAhead': {
    units: ['EUR/MWh', 'GBP/MWh'],
    description: 'Day-ahead market price (GBP/MWh for GB)',
    directional: false,
    syncAreaScoped: false,
    byPsrType: false,
  },
  'load.actual': {
    units: ['MW'],
    description: 'Actual total load',
    directional: false,
    syncAreaScoped: false,
    byPsrType: false,
  },
  'load.forecastDayAhead': {
    units: ['MW'],
    description: 'Day-ahead total load forecast',
    directional: false,
    syncAreaScoped: false,
    byPsrType: false,
  },
  'generation.actual': {
    units: ['MW'],
    description: 'Actual generation, one series per production type',
    directional: false,
    syncAreaScoped: false,
    byPsrType: true,
  },
  'generation.forecastWindSolar': {
    units: ['MW'],
    description: 'Day-ahead wind and solar generation forecast',
    directional: false,
    syncAreaScoped: false,
    byPsrType: true,
  },
  'capacity.installed': {
    units: ['MW'],
    description: 'Installed generation capacity, yearly',
    directional: false,
    syncAreaScoped: false,
    byPsrType: true,
  },
  'flow.physical': {
    units: ['MW'],
    description: 'Physical cross-border flow from area to areaTo',
    directional: true,
    syncAreaScoped: false,
    byPsrType: false,
  },
  'exchange.scheduled': {
    units: ['MW'],
    description: 'Scheduled commercial exchange from area to areaTo',
    directional: true,
    syncAreaScoped: false,
    byPsrType: false,
  },
  'capacity.offeredDayAhead': {
    units: ['MW'],
    description: 'Cross-zonal capacity offered to the day-ahead market from area to areaTo',
    directional: true,
    syncAreaScoped: false,
    byPsrType: false,
  },
  'congestion.redispatchVolume': {
    units: ['MW'],
    description: 'Redispatching volume as published; area == areaTo for internal redispatching',
    directional: true,
    syncAreaScoped: false,
    byPsrType: false,
  },
  frequency: {
    units: ['Hz'],
    description: 'Grid frequency of a synchronous area',
    directional: false,
    syncAreaScoped: true,
    byPsrType: false,
  },
} as const satisfies Record<string, MetricInfo>;

export type MetricId = keyof typeof METRICS;

export const METRIC_IDS = Object.keys(METRICS) as MetricId[];

export function isMetricId(value: unknown): value is MetricId {
  return typeof value === 'string' && Object.hasOwn(METRICS, value);
}

/** ENTSO-E production type codes B01..B25 (docs/sources.md). */
const PSR_TYPE = /^B(0[1-9]|1\d|2[0-5])$/;

/** True for an ENTSO-E production type code `B01`..`B25`. */
export function isPsrType(value: unknown): value is string {
  return typeof value === 'string' && PSR_TYPE.test(value);
}

/**
 * The one check of the shape of a query or series for a metric: `areaTo` exactly for directional metrics, `psrType`
 * (`B01`..`B25`) only for metrics split by production type. Returns the problem, or `undefined` when there is none.
 * Zone codes are not checked here.
 */
export function metricShapeIssue(
  metric: MetricId,
  areaTo: string | undefined,
  psrType: string | undefined,
): string | undefined {
  const info = METRICS[metric] as MetricInfo;
  if (info.directional && (areaTo === undefined || areaTo === '')) {
    return `metric '${metric}' goes from area to areaTo; areaTo is missing`;
  }
  if (!info.directional && areaTo !== undefined) return `metric '${metric}' is not directional; remove areaTo`;
  if (psrType !== undefined) {
    if (!info.byPsrType) return `metric '${metric}' is not split by production type; remove psrType`;
    if (!isPsrType(psrType)) return `psrType must be an ENTSO-E production type B01..B25, got '${psrType}'`;
  }
  return undefined;
}

export function getMetric(id: MetricId): MetricInfo {
  return METRICS[id];
}

/** True when `unit` is allowed for `metric`. */
export function isUnitForMetric(metric: MetricId, unit: Unit): boolean {
  return (METRICS[metric].units as readonly Unit[]).includes(unit);
}

/** Energy units are summed when downsampling; everything else (prices, power, frequency, shares) is averaged. */
export function aggregationForUnit(unit: Unit): Aggregation {
  return unit === 'MWh' ? 'sum' : 'mean';
}
