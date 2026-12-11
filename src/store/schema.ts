/**
 * Store schema (design §7). One long `points` table keyed by series key and timestamp, and a `coverage` view per
 * series. Key columns hold `''` instead of NULL so the primary key and the upsert work on them.
 */

export const SCHEMA_VERSION = 1;

/** Columns that identify one series. Together with `ts` they form the primary key of `points`. */
export const KEY_COLUMNS = ['source', 'metric', 'area', 'area_to', 'psr_type', 'resolution'] as const;

export const CREATE_POINTS = `
CREATE TABLE IF NOT EXISTS points (
  source TEXT NOT NULL,
  metric TEXT NOT NULL,
  area TEXT NOT NULL,
  area_to TEXT NOT NULL DEFAULT '',
  psr_type TEXT NOT NULL DEFAULT '',
  resolution TEXT NOT NULL,
  unit TEXT NOT NULL,
  ts TIMESTAMPTZ NOT NULL,
  value DOUBLE,
  licence TEXT NOT NULL,
  redistributable BOOLEAN NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL,
  licence_attribution TEXT NOT NULL DEFAULT '',
  licence_url TEXT,
  PRIMARY KEY (source, metric, area, area_to, psr_type, resolution, ts)
)`;

/**
 * One row per series. `first_ts` and `last_ts` are period starts. `redistributable` is true only when every stored
 * point of the series is redistributable. The licence fields come from the latest fetch, but a point under a
 * non-redistributable licence takes precedence, so the reported licence always explains a `false` flag.
 */
const LICENCE_RANK = `epoch_ms(fetched_at) + CASE WHEN redistributable THEN 0 ELSE 1000000000000000 END`;

export const CREATE_COVERAGE = `
CREATE OR REPLACE VIEW coverage AS
SELECT
  source, metric, area, area_to, psr_type, resolution,
  arg_max(unit, fetched_at) AS unit,
  min(ts) AS first_ts,
  max(ts) AS last_ts,
  count(*) AS points,
  count(*) - count(value) AS nulls,
  arg_max(licence, ${LICENCE_RANK}) AS licence,
  arg_max(licence_attribution, ${LICENCE_RANK}) AS licence_attribution,
  arg_max(licence_url, ${LICENCE_RANK}) AS licence_url,
  bool_and(redistributable) AS redistributable,
  max(fetched_at) AS last_fetched_at
FROM points
GROUP BY source, metric, area, area_to, psr_type, resolution`;

export const CREATE_META = `CREATE TABLE IF NOT EXISTS store_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`;

/**
 * Ordered schema migrations. Migration `n` (index `n - 1`) takes a store from version `n - 1` to `n`; version 0 is an
 * empty file. A new schema version appends one migration and raises `SCHEMA_VERSION`. Statements must be safe on a
 * store that already has part of the result (`IF NOT EXISTS`, `OR REPLACE`).
 */
export const MIGRATIONS: readonly (readonly string[])[] = Object.freeze([
  // 1: points, the coverage view and the meta table.
  [CREATE_POINTS, CREATE_COVERAGE, CREATE_META],
]);

/** Session-local staging table filled by the appender before an upsert. `seq` orders points: later wins. */
export const CREATE_STAGING = `
CREATE OR REPLACE TEMP TABLE staging (
  seq BIGINT, source TEXT, metric TEXT, area TEXT, area_to TEXT, psr_type TEXT, resolution TEXT, unit TEXT,
  t BIGINT, value DOUBLE, licence TEXT, licence_attribution TEXT, licence_url TEXT, redistributable BOOLEAN
)`;
