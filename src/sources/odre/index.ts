/**
 * ODRÉ adapter (Open Data Réseaux Énergies), dataset `eco2mix-national-tr`: real-time French national balance
 * published by RTE (design §9, docs/sources.md).
 *
 * - No key. Opendatasoft Explore API v2.1: `GET /catalog/datasets/{id}/records?where&order_by&limit&offset` returns
 *   `{ total_count, results }`; `limit` is at most 100 and `offset + limit` at most 10 000.
 * - `date_heure` is ISO 8601 with an offset (`+00:00`), so no local-time conversion is needed.
 * - Values are MW at 15 minutes. The real-time dataset is a rolling window of recent months.
 * - Licence: Licence Ouverte / Open Licence v2.0 (Etalab). Redistributable with attribution.
 */
import { ParseError } from '../../core/errors.js';
import type { Licence } from '../../core/licence.js';
import type { MetricId } from '../../core/metrics.js';
import type { Resolution } from '../../core/resolution.js';
import type { Series } from '../../core/series.js';
import { parseInstant, toIso } from '../../core/time.js';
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

const SOURCE = 'odre' as const;
export const ODRE_BASE_URL = 'https://odre.opendatasoft.com/api/explore/v2.1';
export const ODRE_DATASET = 'eco2mix-national-tr';


export const ODRE_LICENCE: Licence = Object.freeze({
  id: 'etalab-2.0',
  attribution: 'RTE éCO2mix via ODRÉ (Open Data Réseaux Énergies), Licence Ouverte v2.0',
  url: 'https://www.etalab.gouv.fr/wp-content/uploads/2017/04/ETALAB-Licence-Ouverte-v2.0.pdf',
  redistributable: true,
});

/** eco2mix field -> psrType (ENTSO-E production types). Aggregates such as `eolien` or `hydraulique` are skipped. */
export const ODRE_PSR: Readonly<Record<string, string>> = {
  bioenergies: 'B01',
  gaz: 'B04',
  charbon: 'B05',
  fioul: 'B06',
  hydraulique_step_turbinage: 'B10',
  hydraulique_fil_eau_eclusee: 'B11',
  hydraulique_lacs: 'B12',
  nucleaire: 'B14',
  solaire: 'B16',
  eolien_offshore: 'B18',
  eolien_terrestre: 'B19',
};

/**
 * Commercial exchange field -> neighbouring zone. Positive values are imports into France. The combined
 * Germany+Belgium field has no single counterpart zone and is not mapped.
 */
export const ODRE_EXCHANGE: Readonly<Record<string, string>> = {
  ech_comm_angleterre: 'GB',
  ech_comm_espagne: 'ES',
  ech_comm_italie: 'IT-NORD',
  ech_comm_suisse: 'CH',
};

const RESOLUTIONS: readonly Resolution[] = ['PT60M', 'PT30M', 'PT15M'];
const PAGE = 100;
const DAY_MS = 86_400_000;

const LOAD_FIELD: Partial<Record<MetricId, string>> = {
  'load.actual': 'consommation',
  'load.forecastDayAhead': 'prevision_j1',
};

/** Descriptor of the source (design §5). */
export const ODRE_SOURCE: SourceDescriptor = Object.freeze({
  id: SOURCE,
  name: 'ODRÉ (RTE open data)',
  homepage: 'https://odre.opendatasoft.com/',
  // The anonymous quota is 50 000 calls a month; one call a second keeps bursts polite.
  rateLimit: Object.freeze({ requests: 1, intervalMs: 1_000 }),
  licence: ODRE_LICENCE,
});

export class OdreAdapter implements SourceAdapter {
  readonly id = SOURCE;
  readonly descriptor = ODRE_SOURCE;
  readonly #baseUrl: string;

  constructor(options: { baseUrl?: string } = {}) {
    this.#baseUrl = (options.baseUrl ?? ODRE_BASE_URL).replace(/\/+$/, '');
  }

  capabilities(): Capability[] {
    const res: Resolution[] = ['PT15M'];
    return [
      { metric: 'load.actual', areas: ['FR'], resolutions: res },
      { metric: 'load.forecastDayAhead', areas: ['FR'], resolutions: res },
      { metric: 'generation.actual', areas: ['FR'], resolutions: res },
      { metric: 'exchange.scheduled', areas: ['FR'], resolutions: res },
    ];
  }

  async fetch(query: SeriesQuery, ctx: FetchContext): Promise<Series[]> {
    checkQuery(SOURCE, this.capabilities(), query);
    const meta = (extra: Partial<SeriesMeta> = {}): SeriesMeta => ({
      source: SOURCE,
      metric: query.metric,
      area: query.area,
      unit: 'MW',
      licence: ODRE_LICENCE,
      ...extra,
    });
    const build = (m: SeriesMeta, raw: RawPoint[]): Series[] => buildSeries(m, raw, query, RESOLUTIONS, 'PT15M');
    let series: Series[] = [];
    const loadField = LOAD_FIELD[query.metric];
    if (loadField !== undefined) {
      series = build(meta(), column(await this.#records(query, ctx), loadField));
    } else if (query.metric === 'generation.actual') {
      if (query.psrType !== undefined) {
        requireSupported(SOURCE, 'generation of psrType', query.psrType, [...new Set(Object.values(ODRE_PSR))].sort());
      }
      const records = await this.#records(query, ctx);
      for (const [field, psr] of Object.entries(ODRE_PSR)) {
        if (query.psrType !== undefined && query.psrType !== psr) continue;
        series.push(...build(meta({ psrType: psr }), column(records, field)));
      }
    } else if (query.metric === 'exchange.scheduled') {
      requireSupported(SOURCE, 'exchanges with', query.areaTo as string, Object.values(ODRE_EXCHANGE));
      const field = Object.keys(ODRE_EXCHANGE).find((f) => ODRE_EXCHANGE[f] === query.areaTo) as string;
      const raw = column(await this.#records(query, ctx), field).map((p) => ({ t: p.t, v: negate(p.v) }));
      series = build(meta({ areaTo: query.areaTo }), raw);
    }
    return requireData(series, SOURCE, query);
  }

  /** All records in `[start, end)`, one request per day (96 rows) with paging as a safeguard. */
  async #records(query: SeriesQuery, ctx: FetchContext): Promise<Record<string, unknown>[]> {
    const out: Record<string, unknown>[] = [];
    for (const chunk of chunkPeriod(query.start, query.end, DAY_MS)) {
      for (let offset = 0; ; offset += PAGE) {
        const url = new URL(`${this.#baseUrl}/catalog/datasets/${ODRE_DATASET}/records`);
        url.searchParams.set('where', `date_heure >= "${toIso(chunk.start)}" AND date_heure < "${toIso(chunk.end)}"`);
        url.searchParams.set('order_by', 'date_heure');
        url.searchParams.set('limit', String(PAGE));
        url.searchParams.set('offset', String(offset));
        const res = await ctx.http.request({ source: SOURCE, url: url.toString(), signal: ctx.signal });
        const body = parseJson<unknown>(res.text(), SOURCE);
        if (!isRecord(body) || !Array.isArray(body['results'])) {
          throw new ParseError('odre: response has no results array');
        }
        const results = body['results'].filter(isRecord);
        out.push(...results);
        const total = typeof body['total_count'] === 'number' ? body['total_count'] : 0;
        if (results.length < PAGE || offset + PAGE >= total) break;
      }
    }
    return out;
  }
}

function column(records: readonly Record<string, unknown>[], field: string): RawPoint[] {
  return records.map((r, i) => {
    const when = r['date_heure'];
    if (typeof when !== 'string') throw new ParseError(`odre: record ${i} has no date_heure`);
    return { t: parseInstant(when), v: numberOrNull(r[field], `odre ${field} of record ${i}`) };
  });
}
