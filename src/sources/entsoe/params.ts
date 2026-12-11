import { ConfigError } from '../../core/errors.js';
import { isPsrType, type MetricId } from '../../core/metrics.js';
import { getZone } from '../../core/zones.js';
import type { Licence } from '../../core/licence.js';
import type { OutageKind, OutageStatus } from '../../core/outage.js';
import type { OutageQuery, SeriesQuery } from '../types.js';

/**
 * Request parameters of the ENTSO-E Transparency Platform RESTful API (design §6, docs/sources.md §1 and §2).
 * Every value here comes from the public API documentation or a public reference client linked in docs/sources.md.
 */

/**
 * ENTSO-E Transparency Platform data. Not redistributable until the official terms of use are verified (design
 * §4.4, docs/sources.md).
 */
export const ENTSOE_TP_LICENCE: Licence = Object.freeze({
  id: 'ENTSOE-TP',
  attribution: 'ENTSO-E Transparency Platform',
  url: 'https://transparency.entsoe.eu/',
  redistributable: false,
});

export const ENTSOE_DEFAULT_URL = 'https://web-api.tp.entsoe.eu/api';

/** Most TimeSeries a response for the base metrics holds before `offset` paging is needed. */
export const ENTSOE_PAGE_SIZE = 100;
/** Most outage documents one ZIP response holds. */
export const ENTSOE_OUTAGE_PAGE_SIZE = 200;
/** Highest `offset` the API accepts. */
export const ENTSOE_MAX_OFFSET = 4800;

/** Metrics the adapter can fetch, all except `frequency`, which ENTSO-E does not publish. */
export const ENTSOE_METRICS = [
  'price.dayAhead',
  'load.actual',
  'load.forecastDayAhead',
  'generation.actual',
  'generation.forecastWindSolar',
  'capacity.installed',
  'flow.physical',
  'exchange.scheduled',
  'capacity.offeredDayAhead',
  'congestion.redispatchVolume',
] as const satisfies readonly MetricId[];

export type EntsoeMetric = (typeof ENTSOE_METRICS)[number];

export function isEntsoeMetric(metric: MetricId): metric is EntsoeMetric {
  return (ENTSOE_METRICS as readonly string[]).includes(metric);
}

const WIND_SOLAR = new Set(['B16', 'B18', 'B19']);

/** `yyyyMMddHHmm` in UTC. Instants are floored to the minute. */
export function formatEntsoePeriod(t: number): string {
  const iso = new Date(Math.floor(t / 60_000) * 60_000).toISOString();
  return iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10) + iso.slice(11, 13) + iso.slice(14, 16);
}

/** EIC of a zone code; throws `ConfigError` for an unknown zone. */
export function zoneEic(code: string): string {
  const zone = getZone(code);
  if (zone === undefined) throw new ConfigError(`Unknown zone "${code}"`);
  return zone.eic;
}

export type Params = Record<string, string>;

/** Query parameters of one metric request, without period, offset and token. Throws `ConfigError` for bad input. */
export function metricParams(query: SeriesQuery & { metric: EntsoeMetric }): Params {
  const area = zoneEic(query.area);
  const to = (): string => {
    if (query.areaTo === undefined || query.areaTo === '') throw new ConfigError(`${query.metric} needs areaTo`);
    return zoneEic(query.areaTo);
  };
  if (query.psrType !== undefined && !isPsrType(query.psrType)) {
    throw new ConfigError(`Invalid psrType "${query.psrType}", expected B01..B25`);
  }
  const psr: Params = query.psrType === undefined ? {} : { psrType: query.psrType };
  const noPsr = (): void => {
    if (query.psrType !== undefined) throw new ConfigError(`${query.metric} has no psrType`);
  };
  const noAreaTo = (): void => {
    if (query.areaTo !== undefined) throw new ConfigError(`${query.metric} has no areaTo`);
  };

  switch (query.metric) {
    case 'price.dayAhead':
      noPsr();
      noAreaTo();
      return { documentType: 'A44', in_Domain: area, out_Domain: area, 'contract_MarketAgreement.type': 'A01' };
    case 'load.actual':
      noPsr();
      noAreaTo();
      return { documentType: 'A65', processType: 'A16', outBiddingZone_Domain: area };
    case 'load.forecastDayAhead':
      noPsr();
      noAreaTo();
      return { documentType: 'A65', processType: 'A01', outBiddingZone_Domain: area };
    case 'generation.actual':
      noAreaTo();
      return { documentType: 'A75', processType: 'A16', in_Domain: area, ...psr };
    case 'generation.forecastWindSolar':
      noAreaTo();
      if (query.psrType !== undefined && !WIND_SOLAR.has(query.psrType)) {
        throw new ConfigError(`generation.forecastWindSolar takes psrType B16, B18 or B19, got ${query.psrType}`);
      }
      return { documentType: 'A69', processType: 'A01', in_Domain: area, ...psr };
    case 'capacity.installed':
      noAreaTo();
      return { documentType: 'A68', processType: 'A33', in_Domain: area, ...psr };
    case 'flow.physical':
      noPsr();
      return { documentType: 'A11', in_Domain: to(), out_Domain: area };
    case 'exchange.scheduled':
      noPsr();
      return { documentType: 'A09', in_Domain: to(), out_Domain: area };
    case 'capacity.offeredDayAhead':
      noPsr();
      // Implicit allocation (auction.Type A01), day-ahead contract (A01).
      return {
        documentType: 'A31',
        'auction.Type': 'A01',
        'contract_MarketAgreement.Type': 'A01',
        in_Domain: to(),
        out_Domain: area,
      };
    case 'congestion.redispatchVolume': {
      noPsr();
      const areaTo = to();
      // Internal redispatching (A85) when both sides are the same area, cross-border (A46) otherwise.
      return { documentType: 'A63', businessType: areaTo === area ? 'A85' : 'A46', in_Domain: areaTo, out_Domain: area };
    }
  }
}

const KIND_CODE: Record<OutageKind, string> = { planned: 'A53', forced: 'A54' };
const STATUS_CODE: Record<OutageStatus, string> = { active: 'A05', cancelled: 'A09', withdrawn: 'A13' };

/** Query parameters of an outage request, without period, offset and token. Throws `ConfigError` for bad input. */
export function outageParams(query: OutageQuery): Params {
  // The query may come from plain JavaScript; check the enumerations before anything is sent.
  if (!['generation', 'production', 'transmission'].includes(query.assetKind)) {
    throw new ConfigError(`Unknown outage asset kind '${String(query.assetKind)}'`);
  }
  if (query.kind !== undefined && !Object.hasOwn(KIND_CODE, query.kind)) {
    throw new ConfigError(`Unknown outage kind '${String(query.kind)}' (use: ${Object.keys(KIND_CODE).join(', ')})`);
  }
  if (query.status !== undefined && !Object.hasOwn(STATUS_CODE, query.status)) {
    throw new ConfigError(
      `Unknown outage status '${String(query.status)}' (use: ${Object.keys(STATUS_CODE).join(', ')})`,
    );
  }
  const area = zoneEic(query.area);
  const params: Params = {};
  if (query.assetKind === 'transmission') {
    if (query.areaTo === undefined || query.areaTo === '') {
      throw new ConfigError('A transmission outage query needs areaTo');
    }
    if (query.assetId !== undefined) throw new ConfigError('assetId is only for generation and production units');
    Object.assign(params, { documentType: 'A78', in_Domain: zoneEic(query.areaTo), out_Domain: area });
  } else {
    if (query.areaTo !== undefined) throw new ConfigError(`A ${query.assetKind} outage query has no areaTo`);
    Object.assign(params, { documentType: query.assetKind === 'generation' ? 'A80' : 'A77', biddingZone_Domain: area });
    if (query.assetId !== undefined) params.registeredResource = query.assetId;
  }
  if (query.kind !== undefined) params.businessType = KIND_CODE[query.kind];
  if (query.status !== undefined) params.docStatus = STATUS_CODE[query.status];
  return params;
}

/** Full request URL. The token goes last so a truncated log line is least likely to hold it. */
export function buildUrl(base: string, params: Params, start: number, end: number, token: string, offset = 0): string {
  const url = new URL(base);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
  url.searchParams.set('periodStart', formatEntsoePeriod(start));
  url.searchParams.set('periodEnd', formatEntsoePeriod(end));
  if (offset > 0) url.searchParams.set('offset', String(offset));
  url.searchParams.set('securityToken', token);
  return url.toString();
}
