import type { MetricId } from '../core/metrics.js';
import type { Resolution } from '../core/resolution.js';
import type { Series, SourceId } from '../core/series.js';
import type { HttpClient } from '../http/client.js';

/** One thing an adapter can deliver: a metric for a set of areas at the given resolutions (design §5). */
export interface Capability {
  metric: MetricId;
  /** Zone codes from the registry, or synchronous-area codes for `frequency`. */
  areas: readonly string[];
  resolutions: readonly Resolution[];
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
  http: HttpClient;
  env: Readonly<Record<string, string | undefined>>;
  signal?: AbortSignal;
}

export interface SourceAdapter {
  readonly id: SourceId;
  capabilities(): Capability[];
  /**
   * Fetches the query. Returns one series per resolution segment (and per psrType where it applies). Throws
   * `NoDataError` when the source answers that it has nothing for the query.
   */
  fetch(query: SeriesQuery, ctx: FetchContext): Promise<Series[]>;
}
