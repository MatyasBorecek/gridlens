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
}

export const METRICS = {
  'price.dayAhead': {
    units: ['EUR/MWh', 'GBP/MWh'],
    description: 'Day-ahead market price (GBP/MWh for GB)',
    directional: false,
    syncAreaScoped: false,
  },
  'load.actual': { units: ['MW'], description: 'Actual total load', directional: false, syncAreaScoped: false },
  'load.forecastDayAhead': {
    units: ['MW'],
    description: 'Day-ahead total load forecast',
    directional: false,
    syncAreaScoped: false,
  },
  'generation.actual': {
    units: ['MW'],
    description: 'Actual generation, one series per production type',
    directional: false,
    syncAreaScoped: false,
  },
  'generation.forecastWindSolar': {
    units: ['MW'],
    description: 'Day-ahead wind and solar generation forecast',
    directional: false,
    syncAreaScoped: false,
  },
  'capacity.installed': {
    units: ['MW'],
    description: 'Installed generation capacity, yearly',
    directional: false,
    syncAreaScoped: false,
  },
  'flow.physical': {
    units: ['MW'],
    description: 'Physical cross-border flow from area to areaTo',
    directional: true,
    syncAreaScoped: false,
  },
  'exchange.scheduled': {
    units: ['MW'],
    description: 'Scheduled commercial exchange from area to areaTo',
    directional: true,
    syncAreaScoped: false,
  },
  'capacity.offeredDayAhead': {
    units: ['MW'],
    description: 'Cross-zonal capacity offered to the day-ahead market from area to areaTo',
    directional: true,
    syncAreaScoped: false,
  },
  'congestion.redispatchVolume': {
    units: ['MW'],
    description: 'Redispatching volume as published; area == areaTo for internal redispatching',
    directional: true,
    syncAreaScoped: false,
  },
  frequency: {
    units: ['Hz'],
    description: 'Grid frequency of a synchronous area',
    directional: false,
    syncAreaScoped: true,
  },
} as const satisfies Record<string, MetricInfo>;

export type MetricId = keyof typeof METRICS;

export const METRIC_IDS = Object.keys(METRICS) as MetricId[];

export function isMetricId(value: unknown): value is MetricId {
  return typeof value === 'string' && Object.hasOwn(METRICS, value);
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
