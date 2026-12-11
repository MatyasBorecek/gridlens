import { ConfigError, GridlensError, HttpError, NoDataError, ParseError } from '../../core/errors.js';
import { ENTSOE_TP_LICENCE } from '../../core/licence.js';
import type { Outage } from '../../core/outage.js';
import type { Resolution } from '../../core/resolution.js';
import type { Series } from '../../core/series.js';
import { ZONES } from '../../core/zones.js';
import { chunkPeriod } from '../../http/chunk.js';
import { maskSecrets, maskText } from '../../http/mask.js';
import type {
  Capability,
  FetchContext,
  OutageQuery,
  OutageSource,
  SeriesQuery,
  SourceAdapter,
  SourceDescriptor,
} from '../types.js';
import { checkQuery, requireData } from '../common.js';
import { parseOutageDocument } from './outage.js';
import {
  ENTSOE_DEFAULT_URL,
  ENTSOE_MAX_OFFSET,
  ENTSOE_METRICS,
  ENTSOE_OUTAGE_PAGE_SIZE,
  ENTSOE_PAGE_SIZE,
  buildUrl,
  isEntsoeMetric,
  metricParams,
  outageParams,
  type EntsoeMetric,
  type Params,
} from './params.js';
import { applyPriceResolutionRule, convertTimeSeries, mergeAll } from './timeseries.js';
import { acknowledgementReason, children, parseXml, type EntsoeDocument, type XmlNode } from './xml.js';
import { isZip, readZip } from './zip.js';

/** ENTSO-E Transparency Platform adapter (design §6). */

const SOURCE = 'entsoe';
const TOKEN_ENV = 'ENTSOE_API_TOKEN';
const URL_ENV = 'ENTSOE_API_URL';
const NO_DATA = /no matching data found/i;
/** `HttpError.code` of a request the platform rejected with an acknowledgement document. */
export const ENTSOE_REJECTED = 'ENTSOE_REJECTED';
const ACK_CODE = ENTSOE_REJECTED;

/** Code of the error thrown when a chunk still has a full page at the platform's maximum offset. */
export const ENTSOE_TRUNCATED = 'ENTSOE_TRUNCATED';

/** Roots of documents that carry series (docs/sources.md §1). */
const SERIES_ROOTS = new Set(['Publication_MarketDocument', 'GL_MarketDocument', 'Redispatch_MarketDocument']);

function truncated(what: string, chunk: { start: number; end: number }): GridlensError {
  return new GridlensError(
    `ENTSO-E has more ${what} than it serves by offset paging for ${new Date(chunk.start).toISOString()} to ` +
      `${new Date(chunk.end).toISOString()}; ask for a shorter period or a narrower query`,
    ENTSOE_TRUNCATED,
  );
}

function isAcknowledgement(err: unknown): boolean {
  return err instanceof HttpError && err.code === ACK_CODE;
}

const RESOLUTIONS: Record<EntsoeMetric, readonly Resolution[]> = {
  'price.dayAhead': ['PT60M', 'PT30M', 'PT15M'],
  'load.actual': ['PT60M', 'PT30M', 'PT15M'],
  'load.forecastDayAhead': ['PT60M', 'PT30M', 'PT15M'],
  'generation.actual': ['PT60M', 'PT30M', 'PT15M'],
  'generation.forecastWindSolar': ['PT60M', 'PT30M', 'PT15M'],
  'capacity.installed': ['P1Y'],
  'flow.physical': ['PT60M', 'PT15M'],
  'exchange.scheduled': ['PT60M', 'PT15M'],
  'capacity.offeredDayAhead': ['PT60M', 'PT15M'],
  'congestion.redispatchVolume': ['PT60M', 'PT15M'],
};

interface Session {
  base: string;
  token: string;
  ctx: FetchContext;
}

/** Descriptor of the source (design §5). */
export const ENTSOE_SOURCE: SourceDescriptor = Object.freeze({
  id: SOURCE,
  name: 'ENTSO-E Transparency Platform',
  homepage: 'https://transparency.entsoe.eu/',
  keyEnv: TOKEN_ENV,
  // The platform allows 400 requests per minute per token; gridlens stays well below that.
  rateLimit: Object.freeze({ requests: 300, intervalMs: 60_000 }),
  licence: ENTSOE_TP_LICENCE,
});

export class EntsoeAdapter implements SourceAdapter, OutageSource {
  readonly id = SOURCE;
  readonly descriptor = ENTSOE_SOURCE;

  capabilities(): Capability[] {
    const areas = ZONES.map((zone) => zone.code);
    return ENTSOE_METRICS.map((metric) => ({ metric, areas, resolutions: RESOLUTIONS[metric] }));
  }

  async fetch(input: SeriesQuery, ctx: FetchContext): Promise<Series[]> {
    // Zone codes are case-insensitive here; validate everything before the token is looked at (design §5.1).
    const query: SeriesQuery = {
      ...input,
      area: input.area.toUpperCase(),
      ...(input.areaTo !== undefined ? { areaTo: input.areaTo.toUpperCase() } : {}),
    };
    checkQuery(SOURCE, this.capabilities(), query);
    const { metric } = query;
    if (!isEntsoeMetric(metric)) throw new ConfigError(`ENTSO-E does not publish ${metric}`);
    const params = metricParams({ ...query, metric });
    const session = this.#session(ctx);
    const target = {
      metric,
      area: query.area,
      ...(query.areaTo !== undefined ? { areaTo: query.areaTo } : {}),
      ...(query.psrType !== undefined ? { psrType: query.psrType } : {}),
      start: query.start,
      end: query.end,
    };

    const collected: Series[] = [];
    let answered = false;
    for (const chunk of this.#chunks(query.start, query.end)) {
      // All TimeSeries of a chunk, over every page, are converted together, so redispatch volumes are summed across
      // pages and a page boundary never splits a sum.
      const timeSeries: XmlNode[] = [];
      let previousFirst: string | undefined;
      let offset = 0;
      for (;;) {
        let docs: EntsoeDocument[];
        try {
          docs = await this.#get(session, params, chunk.start, chunk.end, offset);
        } catch (err) {
          // "No data" ends paging. On a later page any acknowledgement does: not every endpoint accepts `offset`.
          if (err instanceof NoDataError || (offset > 0 && isAcknowledgement(err))) break;
          throw err;
        }
        answered = true;
        const page: XmlNode[] = [];
        for (const doc of docs) {
          if (!SERIES_ROOTS.has(doc.root)) throw new ParseError(`Unexpected ENTSO-E document ${doc.root} for ${metric}`);
          page.push(...children(doc.node, 'TimeSeries'));
        }
        // An endpoint that ignores `offset` sends the first page again: stop instead of reading it 48 more times.
        const first = page.length > 0 ? JSON.stringify(page[0]) : undefined;
        if (offset > 0 && first !== undefined && first === previousFirst) break;
        previousFirst = first;
        timeSeries.push(...page);
        // A full page (exactly the page size) may have a next one; anything else is complete.
        if (page.length !== ENTSOE_PAGE_SIZE) break;
        if (offset + ENTSOE_PAGE_SIZE > ENTSOE_MAX_OFFSET) throw truncated('TimeSeries', chunk);
        offset += ENTSOE_PAGE_SIZE;
      }
      collected.push(...convertTimeSeries({ TimeSeries: timeSeries }, { ...target, start: chunk.start, end: chunk.end }));
    }
    const series = applyPriceResolutionRule(mergeAll(collected));
    if (!answered || series.length === 0) {
      throw new NoDataError(`ENTSO-E has no ${metric} data for ${describe(query)}`);
    }
    // All-null series count as no data, as in every adapter; the result is sorted by `compareSeries`.
    return requireData(series, SOURCE, query);
  }

  /**
   * Outage documents for a zone or border (design §4.3). Returns every revision the platform sends; use
   * `latestOutageVersions` to keep only the current state of each outage. Throws `NoDataError` when there is none.
   */
  async fetchOutages(query: OutageQuery, ctx: FetchContext): Promise<Outage[]> {
    if (!Number.isFinite(query.start) || !Number.isFinite(query.end) || query.end <= query.start) {
      throw new ConfigError(`${SOURCE}: the period must be a non-empty range (start before end)`);
    }
    const params = outageParams(query);
    const session = this.#session(ctx);
    const outages: Outage[] = [];
    for (const chunk of this.#chunks(query.start, query.end)) {
      for (let offset = 0; ; offset += ENTSOE_OUTAGE_PAGE_SIZE) {
        let docs: EntsoeDocument[];
        try {
          docs = await this.#get(session, params, chunk.start, chunk.end, offset);
        } catch (err) {
          if (err instanceof NoDataError || (offset > 0 && isAcknowledgement(err))) break;
          throw err;
        }
        for (const doc of docs) {
          if (doc.root !== 'Unavailability_MarketDocument') {
            throw new ParseError(`Unexpected ENTSO-E document ${doc.root} in an outage response`);
          }
          outages.push(...parseOutageDocument(doc.node, query.assetKind));
        }
        if (docs.length < ENTSOE_OUTAGE_PAGE_SIZE) break;
        if (offset + ENTSOE_OUTAGE_PAGE_SIZE > ENTSOE_MAX_OFFSET) throw truncated('outage documents', chunk);
      }
    }
    if (outages.length === 0) throw new NoDataError(`ENTSO-E has no ${query.assetKind} outages for ${describe(query)}`);
    // Chunks can return the same outage twice when it spans a chunk boundary.
    const seen = new Set<string>();
    return outages
      .filter((o) => {
        const key = `${o.documentId}|${o.revision}|${o.assetId ?? ''}|${o.start}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .sort((a, b) => a.start - b.start || a.documentId.localeCompare(b.documentId) || a.revision - b.revision);
  }

  #session(ctx: FetchContext): Session {
    const token = ctx.env[TOKEN_ENV]?.trim();
    if (token === undefined || token === '') {
      throw new ConfigError(`${TOKEN_ENV} is not set. Get a token from the ENTSO-E Transparency Platform and put it in .env.`);
    }
    const base = ctx.env[URL_ENV]?.trim() || ENTSOE_DEFAULT_URL;
    return { base, token, ctx };
  }

  #chunks(start: number, end: number): { start: number; end: number }[] {
    if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > start)) {
      throw new RangeError('start must be before end');
    }
    return chunkPeriod(start, end, 'P1Y');
  }

  /**
   * One request. Returns the market documents of the response (one, or the XML files of a ZIP). Acknowledgements
   * become `NoDataError` ("No matching data found") or `HttpError` with the reason text, with the token masked.
   */
  async #get(session: Session, params: Params, start: number, end: number, offset: number): Promise<EntsoeDocument[]> {
    const { base, token, ctx } = session;
    const url = buildUrl(base, params, start, end, token, offset);
    const mask = (value: string): string => maskText(maskSecrets(value, [token]));
    const response = await ctx.http.request({
      source: SOURCE,
      url,
      okStatuses: [400],
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });

    const docs = isZip(response.body)
      ? readZip(response.body)
          .filter((entry) => entry.name.toLowerCase().endsWith('.xml'))
          .map((entry) => parseXml(new TextDecoder().decode(entry.data)))
      : [parseResponse(response.text(), response.status, response.url, mask)];

    for (const doc of docs) {
      if (doc.root !== 'Acknowledgement_MarketDocument') continue;
      const reason = mask(acknowledgementReason(doc.node).text);
      if (NO_DATA.test(reason)) throw new NoDataError(`ENTSO-E: ${reason}`);
      throw new HttpError(`ENTSO-E rejected ${response.url}: ${reason}`, {
        status: response.status,
        url: response.url,
        code: ACK_CODE,
      });
    }
    if (response.status >= 300) {
      throw new HttpError(`ENTSO-E returned HTTP ${response.status} for ${response.url}`, {
        status: response.status,
        url: response.url,
      });
    }
    return docs;
  }
}

function parseResponse(body: string, status: number, url: string, mask: (s: string) => string): EntsoeDocument {
  try {
    return parseXml(body);
  } catch (err) {
    if (status >= 200 && status <= 299) throw err;
    const snippet = mask(body).slice(0, 300).trim();
    throw new HttpError(`ENTSO-E returned HTTP ${status} for ${url}${snippet ? `: ${snippet}` : ''}`, { status, url });
  }
}

function describe(query: { area: string; areaTo?: string; start: number; end: number }): string {
  const where = query.areaTo === undefined ? query.area : `${query.area} -> ${query.areaTo}`;
  return `${where}, ${new Date(query.start).toISOString()} to ${new Date(query.end).toISOString()}`;
}
