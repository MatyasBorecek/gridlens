import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { DuckDBConnection, DuckDBInstance, DuckDBType } from '@duckdb/node-api';
import { ConfigError } from '../core/errors.js';
import type { Licence } from '../core/licence.js';
import type { MetricId, Unit } from '../core/metrics.js';
import {
  RESOLUTIONS,
  isCalendarResolution,
  resolutionMs,
  type CalendarResolution,
  type Resolution,
} from '../core/resolution.js';
import { assertValidSeries, seriesKey, type Series, type SourceId } from '../core/series.js';
import { DELIVERY_TIME_ZONE, addResolution, startOfCalendarPeriod, type Interval } from '../core/time.js';
import { getZone } from '../core/zones.js';
import { CREATE_STAGING, KEY_COLUMNS, MIGRATIONS, SCHEMA_VERSION } from './schema.js';

/** In-memory database, for tests and throw-away work. */
export const MEMORY_STORE = ':memory:';

export interface StoreOptions {
  /**
   * Open without write access. The file must exist and carry the current schema version; nothing is created or
   * migrated.
   */
  readOnly?: boolean;
  /** Clock for `fetched_at`, epoch ms. */
  now?: () => number;
  /**
   * Allow SQL to read or write files outside the store (`COPY ... TO`, `read_csv`, extensions). Default true; the
   * `sql` command turns it off, so a query cannot write files or bypass the licence gate of `export --public`.
   */
  externalAccess?: boolean;
}

/** Identity of a stored series, as in `seriesKey`. */
export interface SeriesKeyFields {
  source: SourceId;
  metric: MetricId;
  area: string;
  areaTo?: string;
  psrType?: string;
  resolution: Resolution;
}

/** One row of the `coverage` view. Times are epoch ms; `first` and `last` are period starts. */
export interface CoverageRow extends SeriesKeyFields {
  key: string;
  unit: Unit;
  first: number;
  last: number;
  points: number;
  /** Points stored with a `null` value (gaps reported by the source). */
  nulls: number;
  /** Licence of the latest fetch; `redistributable` is true only when every stored point is redistributable. */
  licence: Licence;
  lastFetchedAt: number;
}

export interface UpsertResult {
  series: number;
  /** Points whose key was not in the store yet. */
  inserted: number;
  /** Points that replaced a stored point with the same key. */
  updated: number;
}

/** Selects stored series. `psrType` undefined matches every production type. */
export interface SeriesSelector {
  source: SourceId;
  metric: MetricId;
  area: string;
  areaTo?: string;
  psrType?: string;
}

/**
 * Read access to stored series (design §7): what the dashboard and the exports need, without write access or SQL.
 * `Store` implements it.
 */
export interface StoreReader {
  /** One row per stored series, sorted by series key. */
  coverage(): Promise<CoverageRow[]>;
  /**
   * The stored series with exactly this key (`areaTo` and `psrType` undefined mean "none"), with the unit and licence
   * of its coverage row, or `undefined` when the store has no such series. With `range`, only the points whose period
   * starts in `[range.start, range.end)`; the series is returned even when none does.
   */
  readSeries(key: SeriesKeyFields, range?: Interval): Promise<Series | undefined>;
}

/** Formats `Store.copyPoints` writes. */
export type PointsFileFormat = 'parquet' | 'csv';

export interface QueryResult {
  columns: string[];
  /** Plain JSON values: integers as numbers (strings beyond 2^53), timestamps as ISO 8601 UTC strings. */
  rows: Record<string, unknown>[];
}

const ISO_FORMAT = `'%Y-%m-%dT%H:%M:%S.%gZ'`;

/**
 * The local DuckDB store (design §7). Open with `Store.open`, always `close()` it: on Windows the database file
 * stays locked while it is open.
 */
export class Store implements StoreReader {
  readonly path: string;
  readonly readOnly: boolean;
  readonly #instance: DuckDBInstance;
  readonly #conn: DuckDBConnection;
  readonly #now: () => number;
  #closed = false;
  /** Serialises statements: one connection, one transaction at a time. */
  #queue: Promise<unknown> = Promise.resolve();

  private constructor(path: string, readOnly: boolean, instance: DuckDBInstance, conn: DuckDBConnection, now: () => number) {
    this.path = path;
    this.readOnly = readOnly;
    this.#instance = instance;
    this.#conn = conn;
    this.#now = now;
  }

  /**
   * Opens (and, unless read-only, creates) the store at `path`, or an in-memory store for `':memory:'`. The DuckDB
   * binding is loaded on first use so the rest of the library does not need it.
   *
   * The store's `schema_version` is read first. A writable store older than `SCHEMA_VERSION` is brought up to date by
   * the ordered migrations of `schema.ts`, in one transaction; a read-only store must match exactly. A store written
   * by a newer gridlens, or a read-only one that does not match, is a `ConfigError`.
   */
  static async open(path: string, options: StoreOptions = {}): Promise<Store> {
    const readOnly = options.readOnly ?? false;
    const memory = path === MEMORY_STORE;
    if (memory && readOnly) throw new ConfigError('An in-memory store cannot be opened read-only.');
    const fullPath = memory ? path : resolve(path);
    if (!memory && !readOnly) mkdirSync(dirname(fullPath), { recursive: true });
    const { DuckDBInstance } = await import('@duckdb/node-api');
    let instance: DuckDBInstance;
    try {
      const config: Record<string, string> = {};
      if (readOnly) config.access_mode = 'READ_ONLY';
      if (options.externalAccess === false) config.enable_external_access = 'false';
      instance = await DuckDBInstance.create(fullPath, config);
    } catch (err) {
      throw new ConfigError(`Cannot open the store at ${fullPath}: ${err instanceof Error ? err.message : String(err)}`, {
        cause: err,
      });
    }
    let conn: DuckDBConnection | undefined;
    try {
      conn = await instance.connect();
      // Timestamps are UTC everywhere (design §4.1); DuckDB would otherwise render them in the machine's zone.
      await conn.run(`SET TimeZone = 'UTC'`);
      await prepareSchema(conn, fullPath, readOnly);
    } catch (err) {
      conn?.closeSync();
      instance.closeSync();
      throw err;
    }
    return new Store(fullPath, readOnly, instance, conn, options.now ?? Date.now);
  }

  /** Releases the database file. Safe to call twice. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#conn.closeSync();
    this.#instance.closeSync();
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    if (this.#closed) return Promise.reject(new Error('The store is closed.'));
    const next = this.#queue.then(task, task);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  /**
   * Writes series into the store. A point whose key (series key and timestamp) is already stored is replaced, value,
   * unit, licence and `fetched_at` included; within one call the later series wins. Every series is validated first
   * (`ParseError` on a broken invariant) and the whole call is one transaction.
   */
  async upsert(series: readonly Series[]): Promise<UpsertResult> {
    for (const s of series) assertValidSeries(s);
    if (this.readOnly) throw new ConfigError('The store is open read-only.');
    return this.#serial(async () => {
      const total = series.reduce((n, s) => n + s.points.length, 0);
      if (total === 0) return { series: series.length, inserted: 0, updated: 0 };
      const fetchedAt = this.#now();
      const c = this.#conn;
      await c.run(CREATE_STAGING);
      try {
        const app = await c.createAppender('staging', 'main', 'temp');
        try {
        let seq = 0n;
        for (const s of series) {
          for (const p of s.points) {
            app.appendBigInt(seq++);
            app.appendVarchar(s.source);
            app.appendVarchar(s.metric);
            app.appendVarchar(s.area);
            app.appendVarchar(s.areaTo ?? '');
            app.appendVarchar(s.psrType ?? '');
            app.appendVarchar(s.resolution);
            app.appendVarchar(s.unit);
            app.appendBigInt(BigInt(p.t));
            if (p.v === null) app.appendNull();
            else app.appendDouble(p.v);
            app.appendVarchar(s.licence.id);
            app.appendVarchar(s.licence.attribution ?? '');
            if (s.licence.url === undefined) app.appendNull();
            else app.appendVarchar(s.licence.url);
            app.appendBoolean(s.licence.redistributable);
            app.endRow();
          }
        }
          app.flushSync();
        } finally {
          app.closeSync();
        }
        await c.run('BEGIN TRANSACTION');
        try {
          await c.run(`
            CREATE OR REPLACE TEMP TABLE staging_dedup AS
            SELECT * EXCLUDE (seq) FROM staging
            QUALIFY row_number() OVER (
              PARTITION BY source, metric, area, area_to, psr_type, resolution, t ORDER BY seq DESC) = 1`);
          const existing = await c.runAndReadAll(`
            SELECT count(*) AS n FROM staging_dedup s JOIN points p
              ON p.source = s.source AND p.metric = s.metric AND p.area = s.area AND p.area_to = s.area_to
             AND p.psr_type = s.psr_type AND p.resolution = s.resolution AND p.ts = epoch_ms(s.t)::TIMESTAMPTZ`);
          const updated = Number(existing.getRowsJS()[0]?.[0] ?? 0);
          const unique = await c.runAndReadAll('SELECT count(*) FROM staging_dedup');
          const rows = Number(unique.getRowsJS()[0]?.[0] ?? 0);
          await c.run(
            `
            INSERT INTO points (source, metric, area, area_to, psr_type, resolution, unit, ts, value, licence,
                                redistributable, fetched_at, licence_attribution, licence_url)
            SELECT source, metric, area, area_to, psr_type, resolution, unit, epoch_ms(t)::TIMESTAMPTZ, value, licence,
                   redistributable, epoch_ms($fetched::BIGINT)::TIMESTAMPTZ, licence_attribution, licence_url
            FROM staging_dedup
            ON CONFLICT DO UPDATE SET
              unit = excluded.unit, value = excluded.value, licence = excluded.licence,
              redistributable = excluded.redistributable, fetched_at = excluded.fetched_at,
              licence_attribution = excluded.licence_attribution, licence_url = excluded.licence_url`,
            { fetched: fetchedAt },
          );
          await c.run('COMMIT');
          return { series: series.length, inserted: rows - updated, updated };
        } catch (err) {
          // Keep the original error if the rollback fails as well.
          await c.run('ROLLBACK').catch(() => undefined);
          throw err;
        }
      } finally {
        await c.run('DROP TABLE IF EXISTS temp.staging_dedup');
        await c.run('DROP TABLE IF EXISTS temp.staging');
      }
    });
  }

  /** The `coverage` view, sorted by series key. */
  coverage(): Promise<CoverageRow[]> {
    return this.#serial(async () => {
      const r = await this.#conn.runAndReadAll(`
        SELECT source, metric, area, area_to, psr_type, resolution, unit,
               epoch_ms(first_ts) AS first, epoch_ms(last_ts) AS last, points, nulls,
               licence, licence_attribution, licence_url, redistributable, epoch_ms(last_fetched_at) AS last_fetched
        FROM coverage
        ORDER BY source, metric, area, area_to, psr_type, resolution`);
      return r.getRowObjectsJS().map((row) => {
        const key: SeriesKeyFields = {
          source: String(row.source) as SourceId,
          metric: String(row.metric) as MetricId,
          area: String(row.area),
          ...(row.area_to !== '' ? { areaTo: String(row.area_to) } : {}),
          ...(row.psr_type !== '' ? { psrType: String(row.psr_type) } : {}),
          resolution: String(row.resolution) as Resolution,
        };
        const licence = rowLicence(row);
        return {
          ...key,
          key: seriesKey(key),
          unit: String(row.unit) as Unit,
          first: Number(row.first),
          last: Number(row.last),
          points: Number(row.points),
          nulls: Number(row.nulls),
          licence,
          lastFetchedAt: Number(row.last_fetched),
        };
      });
    });
  }

  readSeries(key: SeriesKeyFields, range?: Interval): Promise<Series | undefined> {
    if (range !== undefined && range.end < range.start) {
      return Promise.reject(new RangeError(`range end ${range.end} is before start ${range.start}`));
    }
    return this.#serial(async () => {
      const cov = await this.#conn.runAndReadAll(
        `SELECT unit, licence, licence_attribution, licence_url, redistributable FROM coverage
         WHERE source = $source AND metric = $metric AND area = $area AND area_to = $area_to
           AND psr_type = $psr_type AND resolution = $resolution`,
        keyParams(key),
      );
      const row = cov.getRowObjectsJS()[0];
      if (row === undefined) return undefined;
      const params: Record<string, string | number> = { ...keyParams(key) };
      let rangeFilter = '';
      if (range !== undefined) {
        params.start = range.start;
        params.end = range.end;
        rangeFilter = 'AND ts >= epoch_ms($start::BIGINT)::TIMESTAMPTZ AND ts < epoch_ms($end::BIGINT)::TIMESTAMPTZ';
      }
      const r = await this.#conn.runAndReadAll(
        `SELECT epoch_ms(ts) AS t, value FROM points
         WHERE source = $source AND metric = $metric AND area = $area AND area_to = $area_to
           AND psr_type = $psr_type AND resolution = $resolution ${rangeFilter}
         ORDER BY ts`,
        params,
      );
      const points = r.getRowsJS().map(([t, v]) => ({ t: Number(t), v: v === null ? null : Number(v) }));
      return {
        source: key.source,
        metric: key.metric,
        area: key.area,
        ...(key.areaTo !== undefined && key.areaTo !== '' ? { areaTo: key.areaTo } : {}),
        ...(key.psrType !== undefined && key.psrType !== '' ? { psrType: key.psrType } : {}),
        resolution: key.resolution,
        unit: String(row.unit) as Unit,
        licence: rowLicence(row),
        points,
      };
    });
  }

  /**
   * The parts of `[range.start, range.end)` that stored points cover, merged across every matching series (all
   * resolutions, and all production types when `psrType` is undefined). A point covers its whole period; a point
   * stored with a `null` value counts as covered, because the source has already answered for it.
   */
  async coveredIntervals(selector: SeriesSelector, range: Interval): Promise<Interval[]> {
    if (range.end < range.start) throw new RangeError(`range end ${range.end} is before start ${range.start}`);
    return this.#serial(async () => {
      // DuckDB refuses parameters a statement does not use, so psr_type is only bound when it filters.
      const params: Record<string, string | number> = {
        source: selector.source,
        metric: selector.metric,
        area: selector.area,
        area_to: selector.areaTo ?? '',
        start: range.start,
        end: range.end,
        ...(selector.psrType !== undefined ? { psr_type: selector.psrType } : {}),
      };
      const psrFilter = selector.psrType === undefined ? '' : 'AND psr_type = $psr_type';
      const fixed = RESOLUTIONS.filter((r) => !isCalendarResolution(r));
      const steps = fixed.map((r) => `('${r}', ${resolutionMs(r)})`).join(', ');
      const maxStep = Math.max(...fixed.map((r) => resolutionMs(r) ?? 0));
      // Gaps and islands over the union of [t, t + step) of every matching point with a fixed resolution.
      const islands = await this.#conn.runAndReadAll(
        `
        WITH steps(resolution, step) AS (VALUES ${steps}),
        p AS (
          SELECT DISTINCT epoch_ms(ts) AS t, epoch_ms(ts) + s.step AS e
          FROM points JOIN steps s USING (resolution)
          WHERE source = $source AND metric = $metric AND area = $area AND area_to = $area_to ${psrFilter}
            AND ts >= epoch_ms($start::BIGINT - ${maxStep})::TIMESTAMPTZ AND ts < epoch_ms($end::BIGINT)::TIMESTAMPTZ
        ),
        q AS (
          SELECT t, e, CASE WHEN t <= max(e) OVER (ORDER BY t, e ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)
                       THEN 0 ELSE 1 END AS brk
          FROM p
        ),
        g AS (SELECT t, e, sum(brk) OVER (ORDER BY t, e ROWS UNBOUNDED PRECEDING) AS grp FROM q)
        SELECT min(t) AS s, max(e) AS e FROM g GROUP BY grp ORDER BY s`,
        params,
      );
      const intervals: Interval[] = islands.getRowsJS().map(([s, e]) => ({ start: Number(s), end: Number(e) }));
      // Calendar resolutions (P1D, P1M, P1Y) have no fixed length: their periods end at the next local boundary.
      const calendar = await this.#conn.runAndReadAll(
        `SELECT DISTINCT resolution, epoch_ms(ts) AS t FROM points
         WHERE source = $source AND metric = $metric AND area = $area AND area_to = $area_to ${psrFilter}
           AND resolution IN ('P1D', 'P1M', 'P1Y')
           AND ts >= epoch_ms($start::BIGINT)::TIMESTAMPTZ - INTERVAL 367 DAY AND ts < epoch_ms($end::BIGINT)::TIMESTAMPTZ`,
        params,
      );
      // The period is local to the area's zone when the point starts on one of its boundaries (Fingrid's months start
      // at Helsinki midnight), otherwise to the CET delivery calendar.
      const areaZone = getZone(selector.area)?.timeZone ?? DELIVERY_TIME_ZONE;
      for (const [res, t] of calendar.getRowsJS()) {
        const start = Number(t);
        const resolution = res as CalendarResolution;
        const zone = startOfCalendarPeriod(start, resolution, areaZone) === start ? areaZone : DELIVERY_TIME_ZONE;
        intervals.push({ start, end: addResolution(start, resolution, 1, zone) });
      }
      return clipAndMerge(intervals, range);
    });
  }

  /** The parts of `range` that no stored point covers; what an incremental fetch still has to ask for. */
  async missingIntervals(selector: SeriesSelector, range: Interval): Promise<Interval[]> {
    const covered = await this.coveredIntervals(selector, range);
    const missing: Interval[] = [];
    let cursor = range.start;
    for (const c of covered) {
      if (c.start > cursor) missing.push({ start: cursor, end: c.start });
      cursor = Math.max(cursor, c.end);
    }
    if (cursor < range.end) missing.push({ start: cursor, end: range.end });
    return missing;
  }

  /**
   * Runs one SQL statement and returns its rows as plain JSON values; more than one statement is a `ConfigError`.
   * Open the store read-only and without external access (as the CLI does) to make sure a query cannot change it or
   * write files.
   */
  query(sql: string): Promise<QueryResult> {
    return this.#serial(async () => {
      const statements = await this.#conn.extractStatements(sql);
      if (statements.count !== 1) {
        throw new ConfigError(`Give exactly one SQL statement, got ${statements.count}.`);
      }
      const r = await this.#conn.runAndReadAll(sql);
      const columns = r.columnNames();
      const types = r.columnTypes();
      const rows = r.getRowsJS().map((row) => {
        const out: Record<string, unknown> = {};
        columns.forEach((name, i) => {
          out[name] = toPlain(row[i], types[i]);
        });
        return out;
      });
      return { columns, rows };
    });
  }

  /**
   * Writes the stored points to one Parquet or CSV file at `path` (replaced if it exists), sorted by series key and
   * time. `keys` limits the file to those series; without it every point is written. The export uses this with the
   * keys its licence gate let through (design §7). Parquet keeps real timestamps; CSV gets ISO 8601 UTC text.
   * `area_to` and `psr_type` are NULL where the series has none.
   */
  copyPoints(path: string, format: PointsFileFormat, keys?: readonly SeriesKeyFields[]): Promise<void> {
    return this.#serial(async () => {
      const c = this.#conn;
      const cols = KEY_COLUMNS.join(', ');
      let filter = '';
      try {
        if (keys !== undefined) {
          await c.run(`CREATE OR REPLACE TEMP TABLE copy_keys (${KEY_COLUMNS.map((k) => `${k} TEXT`).join(', ')})`);
          const app = await c.createAppender('copy_keys', 'main', 'temp');
          try {
            for (const k of keys) {
              for (const v of Object.values(keyParams(k))) app.appendVarchar(v);
              app.endRow();
            }
            app.flushSync();
          } finally {
            app.closeSync();
          }
          filter = `SEMI JOIN temp.copy_keys k USING (${cols})`;
        }
        const ts = format === 'csv' ? `${isoSql('ts')} AS ts` : 'ts';
        const fetched = format === 'csv' ? `${isoSql('fetched_at')} AS fetched_at` : 'fetched_at';
        // The store keeps '' for "no counterpart area / production type"; files say NULL, like the JSON export.
        const columns = KEY_COLUMNS.map((k) =>
          k === 'area_to' || k === 'psr_type' ? `NULLIF(points.${k}, '') AS ${k}` : `points.${k}`,
        );
        const select = `
          SELECT ${columns.join(', ')}, unit, ${ts}, value, licence, licence_attribution, licence_url,
                 redistributable, ${fetched}
          FROM points ${filter}
          ORDER BY ${KEY_COLUMNS.map((k) => `points.${k}`).join(', ')}, points.ts`;
        const options = format === 'csv' ? `(FORMAT csv, HEADER true)` : `(FORMAT parquet)`;
        await c.run(`COPY (${select}) TO '${path.replaceAll("'", "''")}' ${options}`);
      } finally {
        if (keys !== undefined) await c.run('DROP TABLE IF EXISTS temp.copy_keys');
      }
    });
  }
}

/** SQL parameters selecting one series by its key, in the order of `KEY_COLUMNS`. */
function keyParams(k: SeriesKeyFields): Record<string, string> {
  return {
    source: k.source,
    metric: k.metric,
    area: k.area,
    area_to: k.areaTo ?? '',
    psr_type: k.psrType ?? '',
    resolution: k.resolution,
  };
}

/** SQL expression rendering a `TIMESTAMPTZ` column as ISO 8601 UTC with milliseconds (`...T00:00:00.000Z`). */
function isoSql(column: string): string {
  return `strftime(${column}, ${ISO_FORMAT})`;
}

function clipAndMerge(intervals: Interval[], range: Interval): Interval[] {
  const clipped = intervals
    .map((i) => ({ start: Math.max(i.start, range.start), end: Math.min(i.end, range.end) }))
    .filter((i) => i.end > i.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: Interval[] = [];
  for (const i of clipped) {
    const last = merged[merged.length - 1];
    if (last !== undefined && i.start <= last.end) last.end = Math.max(last.end, i.end);
    else merged.push({ ...i });
  }
  return merged;
}

function toPlain(value: unknown, type: DuckDBType | undefined): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') {
    return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER)
      ? Number(value)
      : value.toString();
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    const iso = value.toISOString();
    return type !== undefined && String(type) === 'DATE' ? iso.slice(0, 10) : iso;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (value instanceof Uint8Array) return Buffer.from(value).toString('hex');
  if (Array.isArray(value)) return value.map((v) => toPlain(v, undefined));
  if (typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toPlain(v, undefined)]));
  }
  return value;
}

function rowLicence(row: Record<string, unknown>): Licence {
  return {
    id: String(row.licence),
    attribution: String(row.licence_attribution),
    ...(row.licence_url !== null ? { url: String(row.licence_url) } : {}),
    redistributable: row.redistributable === true,
  };
}

/** Reads the schema version and migrates a writable store; see `Store.open`. */
async function prepareSchema(conn: DuckDBConnection, path: string, readOnly: boolean): Promise<void> {
  const version = await readSchemaVersion(conn);
  if (version === SCHEMA_VERSION) return;
  const label = version === undefined ? 'no schema version' : `schema version ${version}`;
  if (version !== undefined && version > SCHEMA_VERSION) {
    throw new ConfigError(
      `The store at ${path} has ${label}, newer than this gridlens supports (${SCHEMA_VERSION}); update gridlens.`,
    );
  }
  if (readOnly) {
    throw new ConfigError(
      `The store at ${path} has ${label}, but this gridlens needs ${SCHEMA_VERSION}. ` +
        "Open it writable once (for example with 'gridlens fetch') to migrate it.",
    );
  }
  if (version === undefined && (await countTables(conn)) > 0) {
    throw new ConfigError(
      `The database at ${path} has tables but no gridlens schema version; it is not a gridlens store.`,
    );
  }
  await conn.run('BEGIN TRANSACTION');
  try {
    for (let v = (version ?? 0) + 1; v <= SCHEMA_VERSION; v++) {
      for (const statement of MIGRATIONS[v - 1] ?? []) await conn.run(statement);
    }
    await conn.run(
      `INSERT INTO store_meta VALUES ('schema_version', '${SCHEMA_VERSION}')
       ON CONFLICT DO UPDATE SET value = excluded.value`,
    );
    await conn.run('COMMIT');
  } catch (err) {
    await conn.run('ROLLBACK').catch(() => undefined);
    throw err;
  }
}

/** The stored `schema_version`, or `undefined` for a store without one (an empty file). */
async function countTables(conn: DuckDBConnection): Promise<number> {
  const r = await conn.runAndReadAll(`SELECT count(*) FROM information_schema.tables WHERE table_schema = 'main'`);
  return Number(r.getRowsJS()[0]?.[0] ?? 0);
}

async function readSchemaVersion(conn: DuckDBConnection): Promise<number | undefined> {
  const meta = await conn.runAndReadAll(
    `SELECT count(*) FROM information_schema.tables WHERE table_schema = 'main' AND table_name = 'store_meta'`,
  );
  if (Number(meta.getRowsJS()[0]?.[0] ?? 0) === 0) return undefined;
  const r = await conn.runAndReadAll(`SELECT value FROM store_meta WHERE key = 'schema_version'`);
  const value = r.getRowsJS()[0]?.[0];
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new ConfigError(`The store has an unreadable schema version '${value}'.`);
  return n;
}
