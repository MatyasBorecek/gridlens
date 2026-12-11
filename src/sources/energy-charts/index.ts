/**
 * Energy-Charts adapter (Fraunhofer ISE), https://api.energy-charts.info/ (design §9, docs/sources.md).
 *
 * - No key. Rate limit per IP and endpoint (token bucket): 2 requests per minute with bursts of 4, `/price` bursts
 *   of 2; HTTP 429 with `Retry-After` beyond that.
 * - Timestamps (`unix_seconds`) mark the start of a period.
 * - Licence: CC BY 4.0 unless a response says otherwise. `/price` carries `license_info` per response: CC BY 4.0
 *   only for some bidding zones, "private and internal use only" for the others. The licence of a price series is
 *   taken from that field, so restricted prices are stored as not redistributable.
 */
import { HttpError, NoDataError, ParseError } from '../../core/errors.js';
import type { Licence } from '../../core/licence.js';
import type { Resolution } from '../../core/resolution.js';
import type { Series } from '../../core/series.js';
import { getZone, neighbours } from '../../core/zones.js';
import { chunkPeriod } from '../../http/chunk.js';
import {
  buildSeries,
  checkQuery,
  isRecord,
  negate,
  numberOrNull,
  parseJson,
  requireData,
  requireSupported,
  scale,
  type RawPoint,
  type SeriesMeta,
} from '../common.js';
import type { Capability, FetchContext, SeriesQuery, SourceAdapter, SourceDescriptor } from '../types.js';

const SOURCE = 'energy-charts' as const;
export const ENERGY_CHARTS_BASE_URL = 'https://api.energy-charts.info';


/** Default licence of Energy-Charts data. */
export const ENERGY_CHARTS_LICENCE: Licence = Object.freeze({
  id: 'CC-BY-4.0',
  attribution: 'Energy-Charts.info (Fraunhofer ISE), CC BY 4.0',
  url: 'https://creativecommons.org/licenses/by/4.0/',
  redistributable: true,
});

/** Registry zone code -> Energy-Charts bidding zone (`bzn`) for `/price`. Codes not listed are identical. */
const BZN_ALIASES: Readonly<Record<string, string>> = {
  'IT-NORD': 'IT-North',
  'IT-CNOR': 'IT-Centre-North',
  'IT-CSUD': 'IT-Centre-South',
  'IT-SUD': 'IT-South',
  'IT-CALA': 'IT-Calabria',
  'IT-SICI': 'IT-Sicily',
  'IT-SARD': 'IT-Sardinia',
  'IE-SEM': 'IE(SEM)',
};

/** Registry zones Energy-Charts publishes day-ahead prices for (the `bzn` enum of its OpenAPI document). */
const PRICE_ZONES = [
  'AT', 'BE', 'BG', 'CH', 'CZ', 'DE-AT-LU', 'DE-LU', 'DK1', 'DK2', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU',
  'IE-SEM', 'IT-CALA', 'IT-CNOR', 'IT-CSUD', 'IT-NORD', 'IT-SARD', 'IT-SICI', 'IT-SUD', 'LT', 'LV', 'ME', 'NL',
  'NO1', 'NO2', 'NO3', 'NO4', 'NO5', 'PL', 'PT', 'RO', 'RS', 'SE1', 'SE2', 'SE3', 'SE4', 'SI', 'SK', 'UA-IPS',
] as const;

/**
 * Registry zone -> Energy-Charts `country` for country-level data (generation, load, flows). Only zones that match
 * one country are listed. DE-LU maps to `de`: Energy-Charts publishes Germany without Luxembourg, which is a small
 * share of the zone; the difference is accepted and documented.
 */
const COUNTRY_OF_ZONE: Readonly<Record<string, string>> = {
  AT: 'at', BA: 'ba', BE: 'be', BG: 'bg', CH: 'ch', CZ: 'cz', 'DE-LU': 'de', EE: 'ee', ES: 'es', FI: 'fi',
  FR: 'fr', GR: 'gr', HR: 'hr', HU: 'hu', LT: 'lt', LV: 'lv', MD: 'md', ME: 'me', MK: 'mk', NL: 'nl', PL: 'pl',
  PT: 'pt', RO: 'ro', RS: 'rs', SI: 'si', SK: 'sk',
};

/** Neighbour names in `/cbpf` and `/cbet` -> ISO 3166-1 country code. */
const COUNTRY_NAMES: Readonly<Record<string, string>> = {
  Albania: 'AL', Austria: 'AT', Belgium: 'BE', 'Bosnia and Herzegovina': 'BA', 'Bosnia-Herzegovina': 'BA',
  Bulgaria: 'BG', Croatia: 'HR', 'Czech Republic': 'CZ', Czechia: 'CZ', Denmark: 'DK', Estonia: 'EE',
  Finland: 'FI', France: 'FR', Germany: 'DE', 'Great Britain': 'GB', 'United Kingdom': 'GB', Greece: 'GR',
  Hungary: 'HU', Ireland: 'IE', Italy: 'IT', Latvia: 'LV', Lithuania: 'LT', Luxembourg: 'LU', Moldova: 'MD',
  Montenegro: 'ME', Netherlands: 'NL', 'North Macedonia': 'MK', Norway: 'NO', Poland: 'PL', Portugal: 'PT',
  Romania: 'RO', Serbia: 'RS', Slovakia: 'SK', Slovenia: 'SI', Spain: 'ES', Sweden: 'SE', Switzerland: 'CH',
  Ukraine: 'UA',
};

/** `/public_power` production type -> ENTSO-E psrType. Pumped-storage consumption and shares are not mapped. */
export const ENERGY_CHARTS_PSR: Readonly<Record<string, string>> = {
  Biomass: 'B01',
  'Fossil brown coal / lignite': 'B02',
  'Fossil coal-derived gas': 'B03',
  'Fossil gas': 'B04',
  'Fossil hard coal': 'B05',
  'Fossil oil': 'B06',
  Geothermal: 'B09',
  'Hydro pumped storage': 'B10',
  'Hydro Run-of-River': 'B11',
  'Hydro water reservoir': 'B12',
  Nuclear: 'B14',
  'Other renewables': 'B15',
  Solar: 'B16',
  Waste: 'B17',
  'Wind offshore': 'B18',
  'Wind onshore': 'B19',
  Others: 'B20',
};

const MARKET_RES: readonly Resolution[] = ['PT15M', 'PT60M'];
const FREQUENCY_REGION = 'DE-Freiburg';
/** Long requests are split so a response stays small: 1 day of 1-second frequency, 31 days of anything else. */
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const COUNTRY_ZONES = Object.keys(COUNTRY_OF_ZONE).sort();

/** Maps an Energy-Charts `/price` `license_info` text to a licence. Anything but CC BY is restricted. */
export function priceLicence(info: unknown): Licence {
  if (typeof info === 'string' && /^\s*CC BY 4\.0\b/.test(info)) {
    return { id: 'CC-BY-4.0', attribution: `Energy-Charts.info; ${info.trim()}`, url: 'https://creativecommons.org/licenses/by/4.0/', redistributable: true };
  }
  const text = typeof info === 'string' && info.trim() !== '' ? info.trim() : 'no licence stated';
  return {
    id: 'RESTRICTED',
    attribution: `Energy-Charts.info; ${text}`,
    url: 'https://api.energy-charts.info/',
    redistributable: false,
  };
}

/** The neighbouring zone of `area` an Energy-Charts neighbour name stands for, when it is unambiguous. */
export function neighbourZone(area: string, name: string): string | undefined {
  const iso = COUNTRY_NAMES[name];
  if (iso === undefined) return undefined;
  const candidates = neighbours(area).filter((code) => getZone(code)?.countries[0] === iso);
  return candidates.length === 1 ? candidates[0] : undefined;
}

function timeAxis(body: Record<string, unknown>): number[] {
  const unix = body['unix_seconds'];
  if (!Array.isArray(unix)) throw new ParseError('energy-charts: response has no unix_seconds array');
  return unix.map((s, i) => {
    if (typeof s !== 'number' || !Number.isInteger(s)) throw new ParseError(`energy-charts: unix_seconds[${i}] is not an integer`);
    return s * 1000;
  });
}

function zip(times: number[], data: unknown, what: string, map: (v: number | null) => number | null = (v) => v): RawPoint[] {
  if (!Array.isArray(data) || data.length !== times.length) {
    throw new ParseError(`energy-charts: ${what} does not match the time axis`);
  }
  return times.map((t, i) => ({ t, v: map(numberOrNull(data[i], `energy-charts ${what}[${i}]`)) }));
}

/** Descriptor of the source (design §5). */
export const ENERGY_CHARTS_SOURCE: SourceDescriptor = Object.freeze({
  id: SOURCE,
  name: 'Energy-Charts (Fraunhofer ISE)',
  homepage: 'https://api.energy-charts.info/',
  // Client-side limit that stays inside the documented per-endpoint bucket (2 requests per minute).
  rateLimit: Object.freeze({ requests: 2, intervalMs: 60_000 }),
  licence: ENERGY_CHARTS_LICENCE,
});

export class EnergyChartsAdapter implements SourceAdapter {
  readonly id = SOURCE;
  readonly descriptor = ENERGY_CHARTS_SOURCE;
  readonly #baseUrl: string;

  constructor(options: { baseUrl?: string } = {}) {
    this.#baseUrl = (options.baseUrl ?? ENERGY_CHARTS_BASE_URL).replace(/\/+$/, '');
  }

  capabilities(): Capability[] {
    return [
      { metric: 'price.dayAhead', areas: [...PRICE_ZONES], resolutions: MARKET_RES },
      { metric: 'generation.actual', areas: COUNTRY_ZONES, resolutions: MARKET_RES },
      { metric: 'load.actual', areas: COUNTRY_ZONES, resolutions: MARKET_RES },
      { metric: 'flow.physical', areas: COUNTRY_ZONES, resolutions: MARKET_RES },
      { metric: 'exchange.scheduled', areas: COUNTRY_ZONES, resolutions: MARKET_RES },
      { metric: 'frequency', areas: ['CE'], resolutions: ['PT1S'] },
    ];
  }

  async fetch(query: SeriesQuery, ctx: FetchContext): Promise<Series[]> {
    checkQuery(SOURCE, this.capabilities(), query);
    const range = { start: query.start, end: query.end };
    let series: Series[];
    switch (query.metric) {
      case 'price.dayAhead':
        series = await this.#price(query, ctx);
        break;
      case 'generation.actual':
      case 'load.actual':
        series = await this.#publicPower(query, ctx);
        break;
      case 'flow.physical':
      case 'exchange.scheduled':
        series = await this.#crossBorder(query, ctx);
        break;
      case 'frequency': {
        const raw: RawPoint[] = [];
        for (const body of await this.#get('frequency', { region: FREQUENCY_REGION }, query, ctx, DAY_MS)) {
          raw.push(...zip(timeAxis(body), body['data'], 'frequency data'));
        }
        series = buildSeries(this.#meta(query, 'Hz', ENERGY_CHARTS_LICENCE), raw, range, ['PT1S'], 'PT1S');
        break;
      }
      default:
        series = [];
    }
    return requireData(series, SOURCE, query);
  }

  #meta(query: SeriesQuery, unit: SeriesMeta['unit'], licence: Licence, extra: Partial<SeriesMeta> = {}): SeriesMeta {
    return { source: SOURCE, metric: query.metric, area: query.area, unit, licence, ...extra };
  }

  async #price(query: SeriesQuery, ctx: FetchContext): Promise<Series[]> {
    const bzn = BZN_ALIASES[query.area] ?? query.area;
    const raw: RawPoint[] = [];
    let licence: Licence | undefined;
    for (const body of await this.#get('price', { bzn }, query, ctx, 31 * DAY_MS)) {
      const unit = body['unit'];
      if (typeof unit === 'string' && unit.replace(/\s+/g, '') !== 'EUR/MWh') {
        throw new ParseError(`energy-charts: unexpected price unit "${unit}"`);
      }
      const l = priceLicence(body['license_info']);
      // The most restrictive licence of all chunks applies to the whole series.
      if (licence === undefined || (licence.redistributable && !l.redistributable)) licence = l;
      raw.push(...zip(timeAxis(body), body['price'], 'price'));
    }
    return buildSeries(this.#meta(query, 'EUR/MWh', licence ?? priceLicence(undefined)), raw, query, MARKET_RES, 'PT15M');
  }

  async #publicPower(query: SeriesQuery, ctx: FetchContext): Promise<Series[]> {
    const country = COUNTRY_OF_ZONE[query.area] as string;
    if (query.metric === 'generation.actual' && query.psrType !== undefined) {
      requireSupported(SOURCE, 'generation of psrType', query.psrType, [...new Set(Object.values(ENERGY_CHARTS_PSR))].sort());
    }
    const byPsr = new Map<string, RawPoint[]>();
    const load: RawPoint[] = [];
    for (const body of await this.#get('public_power', { country }, query, ctx, 31 * DAY_MS)) {
      const times = timeAxis(body);
      const types = body['production_types'];
      if (!Array.isArray(types)) throw new ParseError('energy-charts: response has no production_types array');
      for (const pt of types) {
        if (!isRecord(pt) || typeof pt['name'] !== 'string') continue;
        const name = pt['name'];
        if (name === 'Load') {
          load.push(...zip(times, pt['data'], name));
          continue;
        }
        const psr = ENERGY_CHARTS_PSR[name];
        if (psr === undefined) continue;
        let list = byPsr.get(psr);
        if (list === undefined) byPsr.set(psr, (list = []));
        list.push(...zip(times, pt['data'], name));
      }
    }
    if (query.metric === 'load.actual') {
      return buildSeries(this.#meta(query, 'MW', ENERGY_CHARTS_LICENCE), load, query, MARKET_RES, 'PT15M');
    }
    const out: Series[] = [];
    for (const [psr, raw] of [...byPsr.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      if (query.psrType !== undefined && psr !== query.psrType) continue;
      out.push(...buildSeries(this.#meta(query, 'MW', ENERGY_CHARTS_LICENCE, { psrType: psr }), raw, query, MARKET_RES, 'PT15M'));
    }
    return out;
  }

  async #crossBorder(query: SeriesQuery, ctx: FetchContext): Promise<Series[]> {
    const country = COUNTRY_OF_ZONE[query.area] as string;
    const endpoint = query.metric === 'flow.physical' ? 'cbpf' : 'cbet';
    const raw: RawPoint[] = [];
    for (const body of await this.#get(endpoint, { country }, query, ctx, 31 * DAY_MS)) {
      const times = timeAxis(body);
      const countries = body['countries'];
      if (!Array.isArray(countries)) throw new ParseError('energy-charts: response has no countries array');
      for (const c of countries) {
        if (!isRecord(c) || typeof c['name'] !== 'string') continue;
        if (neighbourZone(query.area, c['name']) !== query.areaTo) continue;
        // GW, positive = import into `area`; the series is the flow from `area` to `areaTo` in MW.
        raw.push(...zip(times, c['data'], c['name'], (v) => scale(negate(v), 1000)));
      }
    }
    const meta = this.#meta(query, 'MW', ENERGY_CHARTS_LICENCE, { areaTo: query.areaTo });
    return buildSeries(meta, raw, query, MARKET_RES, 'PT15M');
  }

  async #get(
    endpoint: string,
    params: Record<string, string>,
    query: SeriesQuery,
    ctx: FetchContext,
    maxSpan: number,
  ): Promise<Record<string, unknown>[]> {
    const bodies: Record<string, unknown>[] = [];
    const notFound: string[] = [];
    const chunks = chunkPeriod(query.start, query.end, maxSpan);
    for (const [i, chunk] of chunks.entries()) {
      const url = new URL(`${this.#baseUrl}/${endpoint}`);
      for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
      // Market data: ask for one hour more after the last chunk, so the point after the query end is there to tell an
      // hourly from a quarter-hourly last value (buildSeries drops it again).
      const end = i === chunks.length - 1 && maxSpan > DAY_MS ? chunk.end + HOUR_MS : chunk.end;
      // UNIX seconds avoid the `+` of an ISO offset; the end is inclusive at Energy-Charts, so stop one second early.
      url.searchParams.set('start', String(Math.floor(chunk.start / 1000)));
      url.searchParams.set('end', String(Math.ceil(end / 1000) - 1));
      let text: string;
      try {
        const res = await ctx.http.request({ source: SOURCE, url: url.toString(), signal: ctx.signal });
        text = res.text();
      } catch (err) {
        if (err instanceof HttpError && err.status === 404) {
          notFound.push(err.message); // Energy-Charts answers 404 for "no data" in this chunk
          continue;
        }
        throw err;
      }
      const body = parseJson<unknown>(text, SOURCE);
      if (!isRecord(body)) throw new ParseError(`energy-charts: /${endpoint} did not return an object`);
      bodies.push(body);
    }
    if (bodies.length === 0) {
      const reason = notFound.length > 0 ? ` (${notFound[0]})` : '';
      throw new NoDataError(`energy-charts has no data for ${query.metric} ${query.area}${reason}`);
    }
    return bodies;
  }
}

