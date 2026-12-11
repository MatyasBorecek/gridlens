import { ConfigError, NoDataError } from '../core/errors.js';
import { METRICS, isMetricId, metricShapeIssue, type MetricId } from '../core/metrics.js';
import type { OutageAssetKind } from '../core/outage.js';
import { isSourceId, type SourceId } from '../core/series.js';
import {
  addDays,
  isValidTimeZone,
  localDate,
  parseInstant,
  toIso,
  zonedMidnightUtc,
  type Interval,
} from '../core/time.js';
import { getZone, isSyncArea } from '../core/zones.js';
import { isOutageSource, type FetchContext, type SourceAdapter } from '../sources/types.js';
import type { Store } from './store.js';

/** One series request of a fetch run: a metric in an area over `[start, end)` (epoch ms, UTC). */
export interface FetchJob {
  source: SourceId;
  metric: MetricId;
  area: string;
  areaTo?: string;
  psrType?: string;
  start: number;
  end: number;
}

export interface FetchJobOptions {
  /** Ask the source for the whole range even where the store already has data. */
  refetch?: boolean;
  ctx: FetchContext;
}

export interface FetchJobResult {
  job: FetchJob;
  /** Intervals sent to the adapter; empty when the store already covered the range. */
  requested: Interval[];
  /** Requests the source answered with "no data". */
  empty: number;
  series: number;
  inserted: number;
  updated: number;
}

/**
 * Fetches one job incrementally: asks the adapter only for the parts of the range that the store does not cover,
 * and upserts what comes back. A `NoDataError` from the adapter counts as an empty answer; any other error stops
 * the job (points of earlier intervals stay stored).
 */
export async function runFetchJob(
  store: Store,
  adapter: SourceAdapter,
  job: FetchJob,
  options: FetchJobOptions,
): Promise<FetchJobResult> {
  if (adapter.id !== job.source) {
    throw new ConfigError(`Adapter '${adapter.id}' cannot fetch source '${job.source}'.`);
  }
  if (!(job.end > job.start)) throw new ConfigError(`Empty range: ${toIso(job.start)} is not before ${toIso(job.end)}.`);
  const range = { start: job.start, end: job.end };
  const selector = {
    source: job.source,
    metric: job.metric,
    area: job.area,
    ...(job.areaTo !== undefined ? { areaTo: job.areaTo } : {}),
    ...(job.psrType !== undefined ? { psrType: job.psrType } : {}),
  };
  const requested = options.refetch ? [range] : await store.missingIntervals(selector, range);
  const result: FetchJobResult = { job, requested, empty: 0, series: 0, inserted: 0, updated: 0 };
  for (const interval of requested) {
    let series;
    try {
      series = await adapter.fetch(
        {
          metric: job.metric,
          area: job.area,
          ...(job.areaTo !== undefined ? { areaTo: job.areaTo } : {}),
          ...(job.psrType !== undefined ? { psrType: job.psrType } : {}),
          start: interval.start,
          end: interval.end,
        },
        options.ctx,
      );
    } catch (err) {
      if (err instanceof NoDataError) {
        result.empty++;
        continue;
      }
      throw err;
    }
    const written = await store.upsert(series);
    result.series += written.series;
    result.inserted += written.inserted;
    result.updated += written.updated;
  }
  return result;
}

/** One outage request of a fetch run: outages of one asset kind in an area (or on a border) over `[start, end)`. */
export interface OutageFetchJob {
  source: SourceId;
  assetKind: OutageAssetKind;
  /** Bidding zone; for transmission the `from` side of the border. */
  area: string;
  /** Only and always for transmission: the `to` side of the border. */
  areaTo?: string;
  start: number;
  end: number;
}

export interface OutageFetchJobResult {
  job: OutageFetchJob;
  /** Intervals sent to the adapter; empty when earlier fetches already covered the range. */
  requested: Interval[];
  /** Requests the source answered with "no data". */
  empty: number;
  /** Outage records received. */
  outages: number;
  inserted: number;
  updated: number;
}

/**
 * Fetches the outages of one job incrementally: asks the adapter only for the parts of the range that no earlier
 * outage fetch of the same asset kind and area covered, stores every revision it gets and records the window. An
 * outage is a document that can be revised after it was fetched; `refetch` asks for the whole range again and picks
 * up later revisions. The adapter must implement `OutageSource`.
 */
export async function runOutageFetchJob(
  store: Store,
  adapter: SourceAdapter,
  job: OutageFetchJob,
  options: FetchJobOptions,
): Promise<OutageFetchJobResult> {
  if (adapter.id !== job.source) {
    throw new ConfigError(`Adapter '${adapter.id}' cannot fetch source '${job.source}'.`);
  }
  if (!isOutageSource(adapter)) throw new ConfigError(`Source '${job.source}' does not publish outages.`);
  if (!(job.end > job.start)) throw new ConfigError(`Empty range: ${toIso(job.start)} is not before ${toIso(job.end)}.`);
  if ((job.assetKind === 'transmission') !== (job.areaTo !== undefined)) {
    throw new ConfigError(
      job.assetKind === 'transmission'
        ? 'Transmission outages need the other side of the border (areaTo).'
        : `${job.assetKind} outages take no areaTo.`,
    );
  }
  const range = { start: job.start, end: job.end };
  const window = {
    source: job.source,
    assetKind: job.assetKind,
    area: job.area,
    ...(job.areaTo !== undefined ? { areaTo: job.areaTo } : {}),
  };
  const requested = options.refetch ? [range] : await store.missingOutageIntervals(window, range);
  const result: OutageFetchJobResult = { job, requested, empty: 0, outages: 0, inserted: 0, updated: 0 };
  for (const interval of requested) {
    try {
      const outages = await adapter.fetchOutages({ ...window, start: interval.start, end: interval.end }, options.ctx);
      const written = await store.upsertOutages(outages);
      result.outages += outages.length;
      result.inserted += written.inserted;
      result.updated += written.updated;
    } catch (err) {
      if (!(err instanceof NoDataError)) throw err;
      result.empty++;
    }
    await store.recordOutageFetch(window, interval);
  }
  return result;
}

/** Input of a single `gridlens fetch --outages` call. Dates as in `resolveDate`. */
export interface OutageFetchSpec {
  source: string;
  assetKind: string;
  areas: string[];
  areaTo?: string;
  from: string;
  to?: string;
}

const OUTAGE_ASSET_KINDS: readonly OutageAssetKind[] = ['generation', 'production', 'transmission'];

/** Validates an outage spec and expands it into jobs, one per area, like `resolveFetchSpec`. Throws `ConfigError`. */
export function resolveOutageFetchSpec(
  spec: OutageFetchSpec,
  options: ResolveOptions = {},
  label = 'fetch',
): OutageFetchJob[] {
  const timeZone = options.timeZone ?? 'UTC';
  if (!isValidTimeZone(timeZone)) throw new ConfigError(`${label}: unknown time zone '${timeZone}'.`);
  if (!isSourceId(spec.source) || (options.sources !== undefined && !options.sources.includes(spec.source))) {
    throw new ConfigError(`${label}: unknown source '${spec.source}'.`);
  }
  const assetKind = spec.assetKind.trim().toLowerCase() as OutageAssetKind;
  if (!OUTAGE_ASSET_KINDS.includes(assetKind)) {
    throw new ConfigError(`${label}: unknown outage kind '${spec.assetKind}'; use ${OUTAGE_ASSET_KINDS.join(', ')}.`);
  }
  if (spec.areas.length === 0) throw new ConfigError(`${label}: no area given.`);
  const areaTo = spec.areaTo === undefined ? undefined : checkArea(spec.areaTo, false, `${label}: areaTo`);
  if (assetKind === 'transmission' && areaTo === undefined) {
    throw new ConfigError(`${label}: transmission outages need the other side of the border (areaTo).`);
  }
  if (assetKind !== 'transmission' && areaTo !== undefined) {
    throw new ConfigError(`${label}: ${assetKind} outages take no areaTo.`);
  }
  const start = resolveDate(spec.from, timeZone, `${label}: from`);
  const now = options.now ?? Date.now();
  const end =
    spec.to === undefined
      ? zonedMidnightUtc(addDays(localDate(now, timeZone), 1), timeZone)
      : resolveDate(spec.to, timeZone, `${label}: to`);
  if (!(end > start)) throw new ConfigError(`${label}: 'from' (${toIso(start)}) must be before 'to' (${toIso(end)}).`);
  const seen = new Set<string>();
  const jobs: OutageFetchJob[] = [];
  for (const raw of spec.areas) {
    const area = checkArea(raw, false, `${label}: area`);
    if (seen.has(area)) continue;
    seen.add(area);
    if (area === areaTo) throw new ConfigError(`${label}: area and areaTo are both '${area}'.`);
    jobs.push({ source: spec.source, assetKind, area, ...(areaTo !== undefined ? { areaTo } : {}), start, end });
  }
  return jobs;
}

/** Input of one entry of a fetch config, or of a single `gridlens fetch` call. Dates as in `resolveDate`. */
export interface FetchSpec {
  source: string;
  metric: string;
  /** One or more areas; every area becomes its own job. */
  areas: string[];
  areaTo?: string;
  psrType?: string;
  from: string;
  to?: string;
}

export interface ResolveOptions {
  /** Time zone of plain dates (`YYYY-MM-DD`). Default `UTC`, as everywhere on the command line (design §8). */
  timeZone?: string;
  /** Clock for the default `to`, epoch ms. */
  now?: number;
  /** Known source ids (the registry's). Without it, only the id's syntax is checked. */
  sources?: readonly string[];
}

/**
 * Turns a date argument into an instant: a plain date `YYYY-MM-DD` is local midnight in `timeZone`; anything else
 * must be an ISO 8601 instant with `Z` or an offset. Throws `ConfigError`.
 */
export function resolveDate(value: string, timeZone: string, label: string): number {
  const text = value.trim();
  try {
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? zonedMidnightUtc(text, timeZone) : parseInstant(text);
  } catch (err) {
    throw new ConfigError(`${label}: ${err instanceof Error ? err.message : String(err)}`, { cause: err });
  }
}

/**
 * Validates a spec and expands it into jobs, one per area. `to` defaults to the start of tomorrow in `timeZone`, so
 * a run fetches up to and including today. Throws `ConfigError` with `label` in the message.
 */
export function resolveFetchSpec(spec: FetchSpec, options: ResolveOptions = {}, label = 'fetch'): FetchJob[] {
  const timeZone = options.timeZone ?? 'UTC';
  if (!isValidTimeZone(timeZone)) throw new ConfigError(`${label}: unknown time zone '${timeZone}'.`);
  if (!isSourceId(spec.source) || (options.sources !== undefined && !options.sources.includes(spec.source))) {
    throw new ConfigError(`${label}: unknown source '${spec.source}'.`);
  }
  if (!isMetricId(spec.metric)) throw new ConfigError(`${label}: unknown metric '${spec.metric}'.`);
  const metric = spec.metric;
  const info = METRICS[metric];
  if (spec.areas.length === 0) throw new ConfigError(`${label}: no area given.`);
  const areaTo = spec.areaTo === undefined ? undefined : checkArea(spec.areaTo, false, `${label}: areaTo`);
  const psrType = spec.psrType?.trim().toUpperCase();
  const issue = metricShapeIssue(metric, areaTo, psrType);
  if (issue !== undefined) throw new ConfigError(`${label}: ${issue}.`);
  const start = resolveDate(spec.from, timeZone, `${label}: from`);
  const now = options.now ?? Date.now();
  const end =
    spec.to === undefined
      ? zonedMidnightUtc(addDays(localDate(now, timeZone), 1), timeZone)
      : resolveDate(spec.to, timeZone, `${label}: to`);
  if (!(end > start)) throw new ConfigError(`${label}: 'from' (${toIso(start)}) must be before 'to' (${toIso(end)}).`);
  const seen = new Set<string>();
  const jobs: FetchJob[] = [];
  for (const raw of spec.areas) {
    const area = checkArea(raw, info.syncAreaScoped, `${label}: area`);
    if (seen.has(area)) continue;
    seen.add(area);
    jobs.push({
      source: spec.source,
      metric,
      area,
      ...(areaTo !== undefined ? { areaTo } : {}),
      ...(psrType !== undefined ? { psrType } : {}),
      start,
      end,
    });
  }
  return jobs;
}

function checkArea(value: string, syncArea: boolean, label: string): string {
  const code = value.trim().toUpperCase();
  if (syncArea) {
    if (!isSyncArea(code)) throw new ConfigError(`${label} '${value}' is not a synchronous area.`);
    return code;
  }
  const zone = getZone(code);
  if (zone === undefined) throw new ConfigError(`${label} '${value}' is not a known bidding zone.`);
  return zone.code;
}

/**
 * Parses a fetch config file (design §8):
 *
 * ```json
 * { "timeZone": "Europe/Brussels", "from": "2025-01-01",
 *   "fetch": [ { "source": "entsoe", "metric": "price.dayAhead", "areas": ["CZ", "DE-LU"] },
 *              { "source": "entsoe", "metric": "flow.physical", "area": "CZ", "areaTo": "DE-LU", "to": "2025-02-01" } ] }
 * ```
 *
 * Top-level `from`, `to` and `timeZone` are defaults for every entry; `options.timeZone` overrides `timeZone`. Throws
 * `ConfigError`.
 */
export function parseFetchConfig(text: string, options: ResolveOptions = {}): FetchJob[] {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (err) {
    throw new ConfigError(`Fetch config is not valid JSON: ${err instanceof Error ? err.message : String(err)}`, {
      cause: err,
    });
  }
  if (!isObject(doc)) throw new ConfigError('Fetch config must be a JSON object.');
  // An explicit option (the CLI's --tz) overrides the file.
  const fileZone = optionalString(doc, 'timeZone', 'config');
  const timeZone = options.timeZone ?? fileZone ?? 'UTC';
  const from = optionalString(doc, 'from', 'config');
  const to = optionalString(doc, 'to', 'config');
  const entries = doc.fetch;
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new ConfigError("Fetch config needs a non-empty 'fetch' array.");
  }
  const jobs: FetchJob[] = [];
  entries.forEach((entry: unknown, i) => {
    const label = `config fetch[${i}]`;
    if (!isObject(entry)) throw new ConfigError(`${label} must be an object.`);
    const known = new Set(['source', 'metric', 'area', 'areas', 'areaTo', 'psrType', 'from', 'to']);
    for (const key of Object.keys(entry)) {
      if (!known.has(key)) throw new ConfigError(`${label}: unknown field '${key}'.`);
    }
    const area = optionalString(entry, 'area', label);
    const areas = entry.areas;
    if ((area === undefined) === (areas === undefined)) {
      throw new ConfigError(`${label}: give exactly one of 'area' or 'areas'.`);
    }
    if (areas !== undefined && (!Array.isArray(areas) || !areas.every((a) => typeof a === 'string'))) {
      throw new ConfigError(`${label}: 'areas' must be an array of strings.`);
    }
    const entryFrom = optionalString(entry, 'from', label) ?? from;
    if (entryFrom === undefined) throw new ConfigError(`${label}: 'from' is missing (here or at the top level).`);
    const entryTo = optionalString(entry, 'to', label) ?? to;
    const areaTo = optionalString(entry, 'areaTo', label);
    const psrType = optionalString(entry, 'psrType', label);
    const spec: FetchSpec = {
      source: requiredString(entry, 'source', label),
      metric: requiredString(entry, 'metric', label),
      areas: area !== undefined ? [area] : (areas as string[]),
      ...(areaTo !== undefined ? { areaTo } : {}),
      ...(psrType !== undefined ? { psrType } : {}),
      from: entryFrom,
      ...(entryTo !== undefined ? { to: entryTo } : {}),
    };
    jobs.push(...resolveFetchSpec(spec, { ...options, timeZone }, label));
  });
  return jobs;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(obj: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new ConfigError(`${label}: '${key}' must be a string.`);
  return value;
}

function requiredString(obj: Record<string, unknown>, key: string, label: string): string {
  const value = optionalString(obj, key, label);
  if (value === undefined) throw new ConfigError(`${label}: '${key}' is missing.`);
  return value;
}
