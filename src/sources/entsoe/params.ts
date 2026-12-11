import { getZone } from '../../core/zones.js';
import type { MetricId } from '../../core/metrics.js';
import type { OutageAssetKind, OutageKind, OutageStatus } from '../../core/outage.js';
import type { SeriesQuery } from '../types.js';

/**
 * Request parameters of the ENTSO-E Transparency Platform RESTful API (design §6, docs/sources.md §1 and §2).
 * Every value here comes from the public API documentation or a public reference client linked in docs/sources.md.
 */

export const ENTSOE_DEFAULT_URL = 'https://web-api.tp.entsoe.eu/api';

/**
 * Client-side rate limit for the HttpClient (`rateLimits.entsoe`). The platform allows 400 requests per minute per
 * token; gridlens stays well below that.
 */
export const ENTSOE_RATE_LIMIT = Object.freeze({ requests: 300, intervalMs: 60_000 });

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

const PSR_TYPE = /^B(0[1-9]|1\d|2[0-5])$/;
const WIND_SOLAR = new Set(['B16', 'B18', 'B19']);

/** `yyyyMMddHHmm` in UTC. Instants are floored to the minute. */
export function formatEntsoePeriod(t: number): string {
  const iso = new Date(Math.floor(t / 60_000) * 60_000).toISOString();
  return iso.slice(0, 4) + iso.slice(5, 7) + iso.slice(8, 10) + iso.slice(11, 13) + iso.slice(14, 16);
}

/** EIC of a zone code; throws `RangeError` for an unknown zone. */
export function zoneEic(code: string): string {
  const zone = getZone(code);
  if (zone === undefined) throw new RangeError(`Unknown zone "${code}"`);
  return zone.eic;
}

export type Params = Record<string, string>;

/** Query parameters of one metric request, without period, offset and token. Throws `RangeError` for bad input. */
export function metricParams(query: SeriesQuery & { metric: EntsoeMetric }): Params {
  const area = zoneEic(query.area);
  const to = (): string => {
    if (query.areaTo === undefined || query.areaTo === '') throw new RangeError(`${query.metric} needs areaTo`);
    return zoneEic(query.areaTo);
  };
  if (query.psrType !== undefined && !PSR_TYPE.test(query.psrType)) {
    throw new RangeError(`Invalid psrType "${query.psrType}", expected B01..B25`);
  }
  const psr: Params = query.psrType === undefined ? {} : { psrType: query.psrType };
  const noPsr = (): void => {
    if (query.psrType !== undefined) throw new RangeError(`${query.metric} has no psrType`);
  };
  const noAreaTo = (): void => {
    if (query.areaTo !== undefined) throw new RangeError(`${query.metric} has no areaTo`);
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
        throw new RangeError(`generation.forecastWindSolar takes psrType B16, B18 or B19, got ${query.psrType}`);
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

/** A request for outage documents (design §4.3, docs/sources.md §2). */
export interface OutageQuery {
  assetKind: OutageAssetKind;
  /** Bidding zone; for transmission the `from` side of the border. */
  area: string;
  /** Only and always for transmission: the `to` side of the border. */
  areaTo?: string;
  /** UTC epoch ms, half-open. */
  start: number;
  end: number;
  /** Only planned or only forced outages; both when not set. */
  kind?: OutageKind;
  /** Only documents with this status. Without it the platform returns active and cancelled ones. */
  status?: OutageStatus;
  /** Only one generation or production unit (its EIC). */
  assetId?: string;
}

const KIND_CODE: Record<OutageKind, string> = { planned: 'A53', forced: 'A54' };
const STATUS_CODE: Record<OutageStatus, string> = { active: 'A05', cancelled: 'A09', withdrawn: 'A13' };

/** Query parameters of an outage request, without period, offset and token. Throws `RangeError` for bad input. */
export function outageParams(query: OutageQuery): Params {
  const area = zoneEic(query.area);
  const params: Params = {};
  if (query.assetKind === 'transmission') {
    if (query.areaTo === undefined || query.areaTo === '') throw new RangeError('A transmission outage query needs areaTo');
    if (query.assetId !== undefined) throw new RangeError('assetId is only for generation and production units');
    Object.assign(params, { documentType: 'A78', in_Domain: zoneEic(query.areaTo), out_Domain: area });
  } else {
    if (query.areaTo !== undefined) throw new RangeError(`A ${query.assetKind} outage query has no areaTo`);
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
