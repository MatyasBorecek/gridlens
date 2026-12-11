/**
 * Energinet adapter (Energi Data Service), https://api.energidataservice.dk/ (design §9, docs/sources.md).
 *
 * - No key. Rate limits are dataset-specific and not published as numbers; HTTP 429 says how long to wait.
 * - `GET /dataset/{name}?start&end&filter&sort&offset&limit` returns `{ total, records }`. Timestamp columns come
 *   in pairs: `...UTC` and `...DK`, both without an offset. Only the UTC column is read.
 * - Licence: CC BY 4.0 with the credit "Source: Energinet (www.energidataservice.dk)", except for the price
 *   datasets (DayAheadPrices, Elspotprices, ImbalancePrice), which the terms exclude from CC BY without stating other
 *   terms. Prices are therefore stored as not redistributable.
 */
import { ParseError } from '../../core/errors.js';
import type { Licence } from '../../core/licence.js';
import type { Resolution } from '../../core/resolution.js';
import type { Series } from '../../core/series.js';
import { addDays, localDate } from '../../core/time.js';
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
  type RawPoint,
  type SeriesMeta,
} from '../common.js';
import type { Capability, FetchContext, SeriesQuery, SourceAdapter, SourceDescriptor } from '../types.js';

const SOURCE = 'energinet' as const;
export const ENERGINET_BASE_URL = 'https://api.energidataservice.dk';


export const ENERGINET_LICENCE: Licence = Object.freeze({
  id: 'CC-BY-4.0',
  attribution: 'Source: Energinet (www.energidataservice.dk)',
  url: 'https://www.energidataservice.dk/terms-and-conditions',
  redistributable: true,
});

/** Price datasets are excluded from CC BY 4.0 and no other terms are stated. */
export const ENERGINET_PRICE_LICENCE: Licence = Object.freeze({
  id: 'RESTRICTED',
  attribution: 'Source: Energinet (www.energidataservice.dk); price data is not covered by CC BY 4.0',
  url: 'https://www.energidataservice.dk/terms-and-conditions',
  redistributable: false,
});

const AREAS = ['DK1', 'DK2'] as const;
const DK_TZ = 'Europe/Copenhagen';
const PAGE_SIZE = 10_000;
const DAY_MS = 86_400_000;

/** ElectricityProdex5MinRealtime column -> psrType. */
const PRODEX_PSR: Readonly<Record<string, string>> = {
  OffshoreWindPower: 'B18',
  OnshoreWindPower: 'B19',
  SolarPower: 'B16',
};

/**
 * ElectricityProdex5MinRealtime exchange column -> neighbouring zone, per price area. Positive values are imports
 * into the price area.
 */
const PRODEX_EXCHANGE: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  DK1: {
    ExchangeGermany: 'DE-LU',
    ExchangeNetherlands: 'NL',
    ExchangeGreatBritain: 'GB',
    ExchangeNorway: 'NO2',
    ExchangeSweden: 'SE3',
    ExchangeGreatBelt: 'DK2',
  },
  DK2: {
    ExchangeGermany: 'DE-LU',
    ExchangeSweden: 'SE4',
    ExchangeGreatBelt: 'DK1',
  },
};

/** Parses a `...UTC` column value such as `2026-12-12T22:45:00` (UTC without an offset). */
export function parseUtcColumn(value: unknown, what: string): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) {
    throw new ParseError(`energinet: ${what} is not a UTC timestamp: ${JSON.stringify(value)}`);
  }
  const t = Date.parse(`${value}Z`);
  if (!Number.isFinite(t)) throw new ParseError(`energinet: ${what} is not a valid date: ${value}`);
  return t;
}

interface DatasetSpec {
  dataset: string;
  timeColumn: string;
  resolutions: readonly Resolution[];
}

const DAY_AHEAD: DatasetSpec = { dataset: 'DayAheadPrices', timeColumn: 'TimeUTC', resolutions: ['PT15M'] };
const PRODEX: DatasetSpec = { dataset: 'ElectricityProdex5MinRealtime', timeColumn: 'Minutes5UTC', resolutions: ['PT5M'] };

/** Descriptor of the source (design §5). */
export const ENERGINET_SOURCE: SourceDescriptor = Object.freeze({
  id: SOURCE,
  name: 'Energinet Energi Data Service',
  homepage: 'https://www.energidataservice.dk/',
  // Modest client-side limit; Energi Data Service publishes no number.
  rateLimit: Object.freeze({ requests: 1, intervalMs: 1_000 }),
  licence: ENERGINET_LICENCE,
});

export class EnerginetAdapter implements SourceAdapter {
  readonly id = SOURCE;
  readonly descriptor = ENERGINET_SOURCE;
  readonly #baseUrl: string;

  constructor(options: { baseUrl?: string } = {}) {
    this.#baseUrl = (options.baseUrl ?? ENERGINET_BASE_URL).replace(/\/+$/, '');
  }

  capabilities(): Capability[] {
    return [
      // DayAheadPrices starts on 1 Oct 2025 (15-minute MTU); older hourly prices are not mapped.
      { metric: 'price.dayAhead', areas: [...AREAS], resolutions: ['PT15M'] },
      { metric: 'generation.actual', areas: [...AREAS], resolutions: ['PT5M'] },
      { metric: 'flow.physical', areas: [...AREAS], resolutions: ['PT5M'] },
    ];
  }

  async fetch(query: SeriesQuery, ctx: FetchContext): Promise<Series[]> {
    checkQuery(SOURCE, this.capabilities(), query);
    const meta = (extra: Partial<SeriesMeta> = {}): SeriesMeta => ({
      source: SOURCE,
      metric: query.metric,
      area: query.area,
      unit: 'MW',
      licence: ENERGINET_LICENCE,
      ...extra,
    });
    let series: Series[] = [];
    if (query.metric === 'price.dayAhead') {
      const records = await this.#records(DAY_AHEAD, query, ctx);
      const raw = records.map((r, i) => ({
        t: parseUtcColumn(r['TimeUTC'], `TimeUTC of record ${i}`),
        v: numberOrNull(r['DayAheadPriceEUR'], `DayAheadPriceEUR of record ${i}`),
      }));
      series = buildSeries(meta({ unit: 'EUR/MWh', licence: ENERGINET_PRICE_LICENCE }), raw, query, ['PT15M'], 'PT15M');
    } else if (query.metric === 'generation.actual') {
      if (query.psrType !== undefined) {
        requireSupported(SOURCE, 'generation of psrType', query.psrType, [...new Set(Object.values(PRODEX_PSR))].sort());
      }
      const records = await this.#records(PRODEX, query, ctx);
      for (const [column, psr] of Object.entries(PRODEX_PSR).sort((a, b) => a[1].localeCompare(b[1]))) {
        if (query.psrType !== undefined && query.psrType !== psr) continue;
        series.push(...buildSeries(meta({ psrType: psr }), this.#column(records, column), query, ['PT5M'], 'PT5M'));
      }
    } else if (query.metric === 'flow.physical') {
      const exchanges = PRODEX_EXCHANGE[query.area] ?? {};
      requireSupported(SOURCE, `flows from ${query.area} to`, query.areaTo as string, Object.values(exchanges));
      const column = Object.keys(exchanges).find((c) => exchanges[c] === query.areaTo) as string;
      const records = await this.#records(PRODEX, query, ctx);
      const raw = this.#column(records, column).map((p) => ({ t: p.t, v: negate(p.v) }));
      series = buildSeries(meta({ areaTo: query.areaTo }), raw, query, ['PT5M'], 'PT5M');
    }
    return requireData(series, SOURCE, query);
  }

  #column(records: Record<string, unknown>[], column: string): RawPoint[] {
    return records.map((r, i) => ({
      t: parseUtcColumn(r['Minutes5UTC'], `Minutes5UTC of record ${i}`),
      v: numberOrNull(r[column], `${column} of record ${i}`),
    }));
  }

  /**
   * Records of one price area in `[start, end)`. Energi Data Service reads `start` and `end` as Danish local dates,
   * so each request asks for whole local days around the chunk and the UTC column is filtered afterwards.
   */
  async #records(spec: DatasetSpec, query: SeriesQuery, ctx: FetchContext): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (const chunk of chunkPeriod(query.start, query.end, 7 * DAY_MS)) {
      const from = localDate(chunk.start, DK_TZ);
      const to = addDays(localDate(chunk.end - 1, DK_TZ), 1);
      let offset = 0;
      for (;;) {
        const url = new URL(`${this.#baseUrl}/dataset/${spec.dataset}`);
        url.searchParams.set('start', from);
        url.searchParams.set('end', to);
        url.searchParams.set('filter', JSON.stringify({ PriceArea: [query.area] }));
        url.searchParams.set('sort', `${spec.timeColumn} ASC`);
        url.searchParams.set('offset', String(offset));
        url.searchParams.set('limit', String(PAGE_SIZE));
        const res = await ctx.http.request({ source: SOURCE, url: url.toString(), signal: ctx.signal });
        const body = parseJson<unknown>(res.text(), SOURCE);
        if (!isRecord(body) || !Array.isArray(body['records'])) {
          throw new ParseError(`energinet: ${spec.dataset} response has no records array`);
        }
        const records = body['records'].filter(isRecord);
        for (const r of records) {
          if (r['PriceArea'] !== undefined && r['PriceArea'] !== query.area) continue;
          const t = parseUtcColumn(r[spec.timeColumn], spec.timeColumn);
          if (t >= chunk.start && t < chunk.end) out.push(r);
        }
        offset += records.length;
        const total = typeof body['total'] === 'number' ? body['total'] : offset;
        if (records.length === 0 || offset >= total) break;
      }
    }
    return out;
  }
}
