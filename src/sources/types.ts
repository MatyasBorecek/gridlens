import type { Licence } from '../core/licence.js';
import type { MetricId } from '../core/metrics.js';
import type { Outage, OutageAssetKind, OutageKind, OutageStatus } from '../core/outage.js';
import type { Resolution } from '../core/resolution.js';
import type { Series, SourceId } from '../core/series.js';
import type { Http } from '../http/client.js';
import type { RateLimit } from '../http/rate-limit.js';

/** One thing an adapter can deliver: a metric for a set of areas at the given resolutions (design §5). */
export interface Capability {
  metric: MetricId;
  /** Zone codes from the registry, or synchronous-area codes for `frequency`. */
  areas: readonly string[];
  resolutions: readonly Resolution[];
}

/**
 * Static facts about a data source (design §5). Each adapter carries its own descriptor; the source list of the
 * CLI and the rate limits of the default HTTP client are derived from the registered adapters' descriptors.
 */
export interface SourceDescriptor {
  readonly id: SourceId;
  readonly name: string;
  readonly homepage: string;
  /** Environment variable holding the API key, when the source needs one. */
  readonly keyEnv?: string;
  /** Client-side rate limit, from the provider's published limits (docs/sources.md). */
  readonly rateLimit: RateLimit;
  /** Default licence of the source's series. A series may carry a more specific one (Energy-Charts prices). */
  readonly licence: Licence;
}

/** A request for one metric in one area over the half-open UTC interval `[start, end)` (epoch ms). */
export interface SeriesQuery {
  metric: MetricId;
  area: string;
  /** Only for directional metrics (`flow.physical`, `exchange.scheduled`). */
  areaTo?: string;
  /** ENTSO-E production type B01..B25. */
  psrType?: string;
  start: number;
  end: number;
}

/** What an adapter gets from its caller. The library never reads `.env` itself; the CLI fills `env`. */
export interface FetchContext {
  http: Http;
  env: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

/**
 * A source of time series. Every adapter keeps the same contract (design §5):
 *
 * - An unusable query (unknown metric or area, bad `areaTo` or `psrType`, empty period) throws `ConfigError`, and
 *   it is checked before credentials, so a bad query never reports a missing key.
 * - A missing API key throws `ConfigError`.
 * - No data (no series, or only series whose values are all `null`) throws `NoDataError`.
 * - Returned series are sorted by `compareSeries`.
 */
export interface SourceAdapter {
  readonly id: SourceId;
  readonly descriptor: SourceDescriptor;
  capabilities(): Capability[];
  /**
   * Fetches the query. Returns one series per resolution segment (and per psrType where it applies), in the order
   * of `compareSeries`.
   */
  fetch(query: SeriesQuery, ctx: FetchContext): Promise<Series[]>;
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

/**
 * A source of outage documents, separate from `SourceAdapter` so series-only adapters need not implement it. Same
 * error contract as `SourceAdapter.fetch`; outages are returned sorted by start, document id and revision.
 */
export interface OutageSource {
  fetchOutages(query: OutageQuery, ctx: FetchContext): Promise<Outage[]>;
}

/** Whether an adapter also serves outages. */
export function isOutageSource(adapter: object): adapter is OutageSource {
  return typeof (adapter as Partial<OutageSource>).fetchOutages === 'function';
}
