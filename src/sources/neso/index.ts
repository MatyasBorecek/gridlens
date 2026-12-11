/**
 * NESO adapter (National Energy System Operator data portal), https://api.neso.energy/ (design §9, docs/sources.md).
 *
 * - No key. CKAN action API; data is read with `datastore_search_sql` (`{ success, result: { records } }`).
 *   NESO asks for at most 1 CKAN request a second and at most 2 datastore requests a minute.
 * - `historic-demand-data`: one resource per year. `SETTLEMENT_DATE` is the local (Europe/London) date and settlement
 *   period 1 starts at local midnight, so a day has 46 or 50 half-hours on clock-change days.
 * - `historic-generation-mix`: `DATETIME` is UTC, half-hourly, MW.
 * - `system-frequency-data`: one resource per month, `dtm` (UTC) and `f` (Hz) at 1 s. Newer months store `dtm` as
 *   text (`2026-11-01 00:00:01`, midnight as `2026-11-01`), older ones as a timestamp.
 * - Licence: NESO Open Data Licence v1.0, based on the Open Government Licence v3.0. Redistributable with attribution.
 */
import { HttpError, ParseError } from '../../core/errors.js';
import type { Licence } from '../../core/licence.js';
import type { Resolution } from '../../core/resolution.js';
import type { Series } from '../../core/series.js';
import { localDate, zonedMidnightUtc } from '../../core/time.js';
import type { Interval } from '../../core/time.js';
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

const SOURCE = 'neso' as const;
export const NESO_BASE_URL = 'https://api.neso.energy/api/3/action';


export const NESO_LICENCE: Licence = Object.freeze({
  id: 'NESO-OD-1.0',
  attribution: 'Supported by National Energy SO Open Data',
  url: 'https://www.neso.energy/data-portal/neso-open-licence',
  redistributable: true,
});

export const NESO_DEMAND_PACKAGE = 'historic-demand-data';
export const NESO_FREQUENCY_PACKAGE = 'system-frequency-data';
export const NESO_GENERATION_MIX_RESOURCE = 'f93d1835-75bc-43e5-84ad-12472b180a98';

/** Generation-mix column -> psrType. WIND (transmission and embedded mixed), HYDRO and IMPORTS are not mapped. */
export const NESO_PSR: Readonly<Record<string, string>> = {
  BIOMASS: 'B01',
  GAS: 'B04',
  COAL: 'B05',
  STORAGE: 'B10',
  NUCLEAR: 'B14',
  SOLAR: 'B16',
  OTHER: 'B20',
};

const LONDON = 'Europe/London';
const HALF_HOUR = 1_800_000;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];
/** Rows per frequency request: 8 hours at 1 s, below the datastore's 32 000-row cap. */
const FREQUENCY_CHUNK_MS = 8 * HOUR_MS;
const ROW_LIMIT = 32_000;
/** Generation-mix rows per request: 365 days at 30 minutes is 17 520 rows, below the row cap. */
const GENERATION_CHUNK_MS = 365 * DAY_MS;

/** `YYYY-MM-DD HH:MM:SS` in UTC; just the date at midnight, which sorts right against text and timestamp columns. */
export function sqlInstant(t: number): string {
  const iso = new Date(t).toISOString();
  const date = iso.slice(0, 10);
  const time = iso.slice(11, 19);
  return time === '00:00:00' ? date : `${date} ${time}`;
}

/** Parses a UTC timestamp without an offset: `2026-11-01`, `2026-11-01 00:00:01` or `2026-11-01T00:00:01`. */
export function parseUtc(value: unknown, what: string): number {
  if (typeof value === 'string') {
    const m = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}(?::\d{2})?))?(?:\.\d+)?$/.exec(value);
    if (m !== null) {
      const t = Date.parse(`${m[1]}T${m[2] ?? '00:00:00'}Z`);
      if (Number.isFinite(t)) return t;
    }
  }
  throw new ParseError(`neso: ${what} is not a UTC timestamp: ${JSON.stringify(value)}`);
}

/** Start of a settlement period in UTC: local midnight of the settlement date plus (period - 1) half-hours. */
export function settlementPeriodStart(date: string, period: number): number {
  return zonedMidnightUtc(date, LONDON) + (period - 1) * HALF_HOUR;
}

/** Splits `[start, end)` into pieces of at most 8 hours that never cross UTC midnight. */
export function frequencyChunks(start: number, end: number): Interval[] {
  const out: Interval[] = [];
  for (let t = start; t < end; ) {
    const next = Math.min(end, t + FREQUENCY_CHUNK_MS, (Math.floor(t / DAY_MS) + 1) * DAY_MS);
    out.push({ start: t, end: next });
    t = next;
  }
  return out;
}

interface Resource {
  id: string;
  name: string;
  active: boolean;
}

/** Descriptor of the source (design §5). */
export const NESO_SOURCE: SourceDescriptor = Object.freeze({
  id: SOURCE,
  name: 'NESO Data Portal',
  homepage: 'https://www.neso.energy/data-portal',
  // The datastore limit (2 a minute) is the binding one, since every data request goes to the datastore.
  rateLimit: Object.freeze({ requests: 2, intervalMs: 60_000 }),
  licence: NESO_LICENCE,
});

export class NesoAdapter implements SourceAdapter {
  readonly id = SOURCE;
  readonly descriptor = NESO_SOURCE;
  readonly #baseUrl: string;
  readonly #packages = new Map<string, Promise<Resource[]>>();

  constructor(options: { baseUrl?: string } = {}) {
    this.#baseUrl = (options.baseUrl ?? NESO_BASE_URL).replace(/\/+$/, '');
  }

  capabilities(): Capability[] {
    return [
      { metric: 'load.actual', areas: ['GB'], resolutions: ['PT30M'] },
      { metric: 'generation.actual', areas: ['GB'], resolutions: ['PT30M'] },
      { metric: 'frequency', areas: ['GB'], resolutions: ['PT1S'] },
    ];
  }

  async fetch(query: SeriesQuery, ctx: FetchContext): Promise<Series[]> {
    checkQuery(SOURCE, this.capabilities(), query);
    const meta = (extra: Partial<SeriesMeta> = {}): SeriesMeta => ({
      source: SOURCE,
      metric: query.metric,
      area: query.area,
      unit: 'MW',
      licence: NESO_LICENCE,
      ...extra,
    });
    let series: Series[] = [];
    if (query.metric === 'load.actual') {
      series = buildSeries(meta(), await this.#demand(query, ctx), query, ['PT30M'], 'PT30M');
    } else if (query.metric === 'generation.actual') {
      const columns = Object.entries(NESO_PSR).filter(([, psr]) => query.psrType === undefined || query.psrType === psr);
      if (query.psrType !== undefined) {
        requireSupported(SOURCE, 'generation of psrType', query.psrType, [...new Set(Object.values(NESO_PSR))].sort());
      }
      if (columns.length > 0) {
        const records: Record<string, unknown>[] = [];
        for (let from = query.start; from < query.end; from += GENERATION_CHUNK_MS) {
          const to = Math.min(from + GENERATION_CHUNK_MS, query.end);
          records.push(
            ...(await this.#sql(
              `SELECT "DATETIME",${columns.map(([c]) => `"${c}"`).join(',')} FROM "${NESO_GENERATION_MIX_RESOURCE}" ` +
                `WHERE "DATETIME" >= '${sqlInstant(from)}' AND "DATETIME" < '${sqlInstant(to)}' ` +
                `ORDER BY "DATETIME" LIMIT ${ROW_LIMIT}`,
              ctx,
            )),
          );
        }
        for (const [column, psr] of columns) {
          const raw = records.map((r, i) => ({
            t: parseUtc(r['DATETIME'], `DATETIME of record ${i}`),
            v: numberOrNull(r[column], `neso ${column} of record ${i}`),
          }));
          series.push(...buildSeries(meta({ psrType: psr }), raw, query, ['PT30M'], 'PT30M'));
        }
      }
    } else if (query.metric === 'frequency') {
      series = buildSeries(meta({ unit: 'Hz' }), await this.#frequency(query, ctx), query, ['PT1S'], 'PT1S');
    }
    return requireData(series, SOURCE, query);
  }

  async #demand(query: SeriesQuery, ctx: FetchContext): Promise<RawPoint[]> {
    const reload = { done: false };
    const first = localDate(query.start, LONDON);
    const last = localDate(query.end - 1, LONDON);
    const out: RawPoint[] = [];
    for (let year = Number(first.slice(0, 4)); year <= Number(last.slice(0, 4)); year++) {
      const pattern = new RegExp(`\\b${year}\\b`);
      const resource = await this.#resource(NESO_DEMAND_PACKAGE, (r) => pattern.test(r.name), reload, ctx);
      if (resource === undefined) continue;
      const from = first > `${year}-01-01` ? first : `${year}-01-01`;
      const to = last < `${year}-12-31` ? last : `${year}-12-31`;
      // `SELECT *`: the newer yearly files add FORECAST_ACTUAL_INDICATOR, older ones lack it, and naming a missing
      // column fails the query.
      const records = await this.#sql(
        `SELECT * FROM "${resource.id}" ` +
          `WHERE "SETTLEMENT_DATE" >= '${from}' AND "SETTLEMENT_DATE" <= '${to}' ` +
          `ORDER BY "SETTLEMENT_DATE","SETTLEMENT_PERIOD" LIMIT ${ROW_LIMIT}`,
        ctx,
      );
      records.forEach((r, i) => {
        // The current year's file can carry forecast rows ("F"); only actuals ("A") are load.actual.
        const indicator = r['FORECAST_ACTUAL_INDICATOR'];
        if (typeof indicator === 'string' && indicator.trim() !== '' && indicator.trim().toUpperCase() !== 'A') return;
        const date = r['SETTLEMENT_DATE'];
        const period = numberOrNull(r['SETTLEMENT_PERIOD'], `neso SETTLEMENT_PERIOD of record ${i}`);
        if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(date) || period === null || period < 1) {
          throw new ParseError(`neso: record ${i} has no valid settlement date and period`);
        }
        out.push({
          t: settlementPeriodStart(date.slice(0, 10), period),
          v: numberOrNull(r['ND'], `neso ND of record ${i}`),
        });
      });
    }
    return out;
  }

  async #frequency(query: SeriesQuery, ctx: FetchContext): Promise<RawPoint[]> {
    const reload = { done: false };
    const out: RawPoint[] = [];
    for (const chunk of frequencyChunks(query.start, query.end)) {
      // A chunk never crosses UTC midnight, so it lies within one monthly resource.
      const day = new Date(chunk.start);
      const month = MONTHS[day.getUTCMonth()] as string;
      const pattern = new RegExp(`^${month}\\s+${day.getUTCFullYear()}\\b`, 'i');
      const resource = await this.#resource(NESO_FREQUENCY_PACKAGE, (r) => pattern.test(r.name.trim()), reload, ctx);
      if (resource === undefined) continue;
      const records = await this.#sql(
        `SELECT "dtm","f" FROM "${resource.id}" ` +
          `WHERE "dtm" >= '${sqlInstant(chunk.start)}' AND "dtm" < '${sqlInstant(chunk.end)}' ` +
          `ORDER BY "dtm" LIMIT ${ROW_LIMIT}`,
        ctx,
      );
      records.forEach((r, i) => {
        const t = parseUtc(r['dtm'], `dtm of record ${i}`);
        if (t >= chunk.start && t < chunk.end) out.push({ t, v: numberOrNull(r['f'], `neso f of record ${i}`) });
      });
    }
    return out;
  }

  /**
   * The first active resource of the package that matches. On a miss the cached package is dropped and loaded again,
   * once per fetch (`reload`), so a month or year NESO added after the first load is found.
   */
  async #resource(
    pkg: string,
    match: (r: Resource) => boolean,
    reload: { done: boolean },
    ctx: FetchContext,
  ): Promise<Resource | undefined> {
    const find = (list: Resource[]): Resource | undefined => list.find((r) => r.active && match(r));
    const found = find(await this.#resources(pkg, ctx));
    if (found !== undefined || reload.done) return found;
    reload.done = true;
    this.#packages.delete(pkg);
    return find(await this.#resources(pkg, ctx));
  }

  /** The package's resources, cached per adapter instance (resource ids change only when NESO adds a month or year). */
  #resources(pkg: string, ctx: FetchContext): Promise<Resource[]> {
    let cached = this.#packages.get(pkg);
    if (cached === undefined) {
      cached = this.#call(`package_show?id=${encodeURIComponent(pkg)}`, ctx).then((result) => {
        const list = isRecord(result) && Array.isArray(result['resources']) ? result['resources'] : undefined;
        if (list === undefined) throw new ParseError(`neso: package ${pkg} has no resources`);
        return list.filter(isRecord).map((r) => ({
          id: String(r['id'] ?? ''),
          name: String(r['name'] ?? ''),
          active: r['datastore_active'] === true,
        }));
      });
      cached.catch(() => this.#packages.delete(pkg));
      this.#packages.set(pkg, cached);
    }
    return cached;
  }

  async #sql(sql: string, ctx: FetchContext): Promise<Record<string, unknown>[]> {
    const result = await this.#call(`datastore_search_sql?sql=${encodeURIComponent(sql)}`, ctx);
    if (!isRecord(result) || !Array.isArray(result['records'])) {
      throw new ParseError('neso: datastore response has no records array');
    }
    const records = result['records'].filter(isRecord);
    // Every query asks for at most ROW_LIMIT rows; a full page means rows may be missing, so fail rather than truncate.
    if (records.length >= ROW_LIMIT) throw new ParseError(`neso: a query returned ${records.length} rows, the row limit`);
    return records;
  }

  async #call(action: string, ctx: FetchContext): Promise<unknown> {
    const res = await ctx.http.request({ source: SOURCE, url: `${this.#baseUrl}/${action}`, signal: ctx.signal });
    const body = parseJson<unknown>(res.text(), SOURCE);
    if (!isRecord(body)) throw new ParseError('neso: response is not a JSON object');
    if (body['success'] !== true) {
      // CKAN reports a refused action in the body, sometimes with status 200: the request failed (design §5.1).
      const error = isRecord(body['error']) ? String(body['error']['message'] ?? '') : '';
      throw new HttpError(`neso: request failed${error ? `: ${error}` : ''}`, { status: res.status, url: res.url });
    }
    return body['result'];
  }
}
