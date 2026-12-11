/**
 * Fingrid open-data adapter, https://data.fingrid.fi/ (design §9, docs/sources.md). Only the public open-data API is
 * used.
 *
 * - Needs a free key, sent in the `x-api-key` header and read from `FINGRID_API_KEY`. Limits: 10 000 requests a day
 *   and one request every 2 seconds.
 * - `GET /api/datasets/{id}/data?startTime&endTime&format=json&page&pageSize&sortBy&sortOrder` returns
 *   `{ data: [{ datasetId, startTime, endTime, value }], pagination: { currentPage, lastPage, ... } }`.
 *   `startTime` is ISO 8601 UTC with `Z`.
 * - Most datasets moved from hourly to 15-minute values on 2023-06-13 (Nordic 15-minute imbalance settlement).
 * - Licence: CC BY 4.0, "Source Fingrid / data.fingrid.fi, license CC 4.0 BY".
 */
import { ConfigError, ParseError } from '../../core/errors.js';
import type { Licence } from '../../core/licence.js';
import type { MetricId } from '../../core/metrics.js';
import { resolutionMs, type Resolution } from '../../core/resolution.js';
import type { Series } from '../../core/series.js';
import { parseInstant, toIso } from '../../core/time.js';
import { chunkPeriod } from '../../http/chunk.js';
import {
  buildSeries,
  checkQuery,
  isRecord,
  numberOrNull,
  parseJson,
  requireData,
  requireSupported,
  type RawPoint,
  type SeriesMeta,
} from '../common.js';
import type { Capability, FetchContext, SeriesQuery, SourceAdapter, SourceDescriptor } from '../types.js';

const SOURCE = 'fingrid' as const;
export const FINGRID_BASE_URL = 'https://data.fingrid.fi/api';
export const FINGRID_KEY_VARIABLE = 'FINGRID_API_KEY';


export const FINGRID_LICENCE: Licence = Object.freeze({
  id: 'CC-BY-4.0',
  attribution: 'Source Fingrid / data.fingrid.fi, license CC 4.0 BY',
  url: 'https://data.fingrid.fi/en/about',
  redistributable: true,
});

/**
 * Dataset ids (data.fingrid.fi/en/datasets/{id}). Cross-border flows are measured, positive from Finland to the
 * neighbour ("Positive sign means transmission from Finland to …" on each dataset page).
 */
export const FINGRID_DATASETS = Object.freeze({
  consumption: 124,
  wind: 75,
  frequency: 177,
  flow: Object.freeze({ SE1: 60, SE3: 61, EE: 55, NO4: 57 } as Record<string, number>),
});

const HOURLY_TO_QUARTER: readonly Resolution[] = ['PT60M', 'PT15M'];
const PAGE_SIZE = 20_000;
const DAY_MS = 86_400_000;

interface DatasetQuery {
  dataset: number;
  resolutions: readonly Resolution[];
  fallback: Resolution;
}

const BY_METRIC: Partial<Record<MetricId, DatasetQuery>> = {
  'load.actual': { dataset: FINGRID_DATASETS.consumption, resolutions: HOURLY_TO_QUARTER, fallback: 'PT15M' },
  frequency: { dataset: FINGRID_DATASETS.frequency, resolutions: ['PT3M'], fallback: 'PT3M' },
};

/** Descriptor of the source (design §5). */
export const FINGRID_SOURCE: SourceDescriptor = Object.freeze({
  id: SOURCE,
  name: 'Fingrid Open Data',
  homepage: 'https://data.fingrid.fi/',
  keyEnv: FINGRID_KEY_VARIABLE,
  rateLimit: Object.freeze({ requests: 1, intervalMs: 2_000 }),
  licence: FINGRID_LICENCE,
});

export class FingridAdapter implements SourceAdapter {
  readonly id = SOURCE;
  readonly descriptor = FINGRID_SOURCE;
  readonly #baseUrl: string;

  constructor(options: { baseUrl?: string } = {}) {
    this.#baseUrl = (options.baseUrl ?? FINGRID_BASE_URL).replace(/\/+$/, '');
  }

  capabilities(): Capability[] {
    return [
      { metric: 'load.actual', areas: ['FI'], resolutions: ['PT15M', 'PT60M'] },
      { metric: 'generation.actual', areas: ['FI'], resolutions: ['PT15M', 'PT60M'] },
      { metric: 'flow.physical', areas: ['FI'], resolutions: ['PT15M', 'PT60M'] },
      { metric: 'frequency', areas: ['NORDIC'], resolutions: ['PT3M'] },
    ];
  }

  async fetch(query: SeriesQuery, ctx: FetchContext): Promise<Series[]> {
    checkQuery(SOURCE, this.capabilities(), query);
    const meta = (extra: Partial<SeriesMeta> = {}): SeriesMeta => ({
      source: SOURCE,
      metric: query.metric,
      area: query.area,
      unit: 'MW',
      licence: FINGRID_LICENCE,
      ...extra,
    });
    if (query.metric === 'generation.actual' && query.psrType !== undefined) {
      requireSupported(SOURCE, 'generation of psrType', query.psrType, ['B19']);
    }
    if (query.metric === 'flow.physical') {
      requireSupported(SOURCE, 'flows to', query.areaTo as string, Object.keys(FINGRID_DATASETS.flow));
    }
    const key = ctx.env[FINGRID_KEY_VARIABLE];
    if (key === undefined || key.trim() === '') {
      throw new ConfigError(`fingrid needs an API key: set ${FINGRID_KEY_VARIABLE} in .env (free at data.fingrid.fi)`);
    }
    let series: Series[] = [];
    const direct = BY_METRIC[query.metric];
    if (direct !== undefined) {
      const raw = await this.#data(direct.dataset, direct.resolutions, query, key.trim(), ctx);
      const unit = query.metric === 'frequency' ? 'Hz' : 'MW';
      series = buildSeries(meta({ unit }), raw, query, direct.resolutions, direct.fallback);
    } else if (query.metric === 'generation.actual') {
      const raw = await this.#data(FINGRID_DATASETS.wind, HOURLY_TO_QUARTER, query, key.trim(), ctx);
      series = buildSeries(meta({ psrType: 'B19' }), raw, query, HOURLY_TO_QUARTER, 'PT15M');
    } else if (query.metric === 'flow.physical') {
      const dataset = FINGRID_DATASETS.flow[query.areaTo as string] as number;
      const raw = await this.#data(dataset, HOURLY_TO_QUARTER, query, key.trim(), ctx);
      series = buildSeries(meta({ areaTo: query.areaTo }), raw, query, HOURLY_TO_QUARTER, 'PT15M');
    }
    return requireData(series, SOURCE, query);
  }

  async #data(
    dataset: number,
    resolutions: readonly Resolution[],
    query: SeriesQuery,
    key: string,
    ctx: FetchContext,
  ): Promise<RawPoint[]> {
    const out: RawPoint[] = [];
    // A row states its own period (endTime - startTime); use it when it is one of the dataset's resolutions, so a lone
    // or gap-bordered point is not given a guessed resolution.
    const byDuration = new Map(resolutions.map((r) => [resolutionMs(r) ?? -1, r] as const));
    for (const chunk of chunkPeriod(query.start, query.end, 31 * DAY_MS)) {
      for (let page = 1; ; page++) {
        const url = new URL(`${this.#baseUrl}/datasets/${dataset}/data`);
        url.searchParams.set('startTime', toIso(chunk.start));
        // endTime is inclusive in the API; asking up to the last millisecond keeps the range half-open.
        url.searchParams.set('endTime', toIso(chunk.end - 1));
        url.searchParams.set('format', 'json');
        url.searchParams.set('page', String(page));
        url.searchParams.set('pageSize', String(PAGE_SIZE));
        url.searchParams.set('sortBy', 'startTime');
        url.searchParams.set('sortOrder', 'asc');
        const res = await ctx.http.request({
          source: SOURCE,
          url: url.toString(),
          signal: ctx.signal,
          headers: { 'x-api-key': key },
        });
        const body = parseJson<unknown>(res.text(), SOURCE);
        if (!isRecord(body) || !Array.isArray(body['data'])) {
          throw new ParseError(`fingrid: dataset ${dataset} response has no data array`);
        }
        body['data'].forEach((row, i) => {
          if (!isRecord(row) || typeof row['startTime'] !== 'string') {
            throw new ParseError(`fingrid: row ${i} of dataset ${dataset} has no startTime`);
          }
          const t = parseInstant(row['startTime']);
          if (t >= chunk.start && t < chunk.end) {
            const point: RawPoint = { t, v: numberOrNull(row['value'], `fingrid value of row ${i}`) };
            const res = typeof row['endTime'] === 'string' ? byDuration.get(parseInstant(row['endTime']) - t) : undefined;
            if (res !== undefined) point.res = res;
            out.push(point);
          }
        });
        const pagination = isRecord(body['pagination']) ? body['pagination'] : {};
        const lastPage = typeof pagination['lastPage'] === 'number' ? pagination['lastPage'] : page;
        if (page >= lastPage || body['data'].length === 0) break;
      }
    }
    return out;
  }
}
