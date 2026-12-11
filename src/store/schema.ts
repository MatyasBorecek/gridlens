/**
 * Store schema (design §7). One long `points` table keyed by series key and timestamp, and a `coverage` view per
 * series. Outages are events, not series (design §4.3): they live in their own `outages` table, and
 * `outage_fetches` records which windows were fetched. Key columns hold `''` instead of NULL so the primary keys
 * and the upserts work on them.
 */

export const SCHEMA_VERSION = 2;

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
 * One row per published outage record (design §4.3). Every revision of an outage document is kept; readers pick the
 * latest one. A revision can list several assets or windows, so the asset and the window are part of the key.
 */
export const CREATE_OUTAGES = `
CREATE TABLE IF NOT EXISTS outages (
  source TEXT NOT NULL,
  asset_kind TEXT NOT NULL,
  area TEXT NOT NULL,
  area_to TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  start_ts TIMESTAMPTZ NOT NULL,
  end_ts TIMESTAMPTZ NOT NULL,
  document_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at TIMESTAMPTZ,
  asset_id TEXT NOT NULL DEFAULT '',
  asset_name TEXT,
  psr_type TEXT,
  nominal_mw DOUBLE,
  available_mw DOUBLE,
  unavailable_mw DOUBLE,
  reason TEXT,
  licence TEXT NOT NULL,
  licence_attribution TEXT NOT NULL DEFAULT '',
  licence_url TEXT,
  redistributable BOOLEAN NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (source, asset_kind, document_id, revision, area, area_to, asset_id, start_ts, end_ts)
)`;

/**
 * Windows an outage fetch has asked the source for, whether or not it returned outages. An incremental outage fetch
 * asks only for the parts of its range that no recorded window covers.
 */
export const CREATE_OUTAGE_FETCHES = `
CREATE TABLE IF NOT EXISTS outage_fetches (
  source TEXT NOT NULL,
  asset_kind TEXT NOT NULL,
  area TEXT NOT NULL,
  area_to TEXT NOT NULL DEFAULT '',
  start_ts TIMESTAMPTZ NOT NULL,
  end_ts TIMESTAMPTZ NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL
)`;

/**
 * Ordered schema migrations. Migration `n` (index `n - 1`) takes a store from version `n - 1` to `n`; version 0 is an
 * empty file. A new schema version appends one migration and raises `SCHEMA_VERSION`. Statements must be safe on a
 * store that already has part of the result (`IF NOT EXISTS`, `OR REPLACE`).
 */
export const MIGRATIONS: readonly (readonly string[])[] = Object.freeze([
  // 1: points, the coverage view and the meta table.
  [CREATE_POINTS, CREATE_COVERAGE, CREATE_META],
  // 2: outages and the windows fetched for them.
  [CREATE_OUTAGES, CREATE_OUTAGE_FETCHES],
]);

/** Session-local staging table filled by the appender before an upsert. `seq` orders points: later wins. */
export const CREATE_STAGING = `
CREATE OR REPLACE TEMP TABLE staging (
  seq BIGINT, source TEXT, metric TEXT, area TEXT, area_to TEXT, psr_type TEXT, resolution TEXT, unit TEXT,
  t BIGINT, value DOUBLE, licence TEXT, licence_attribution TEXT, licence_url TEXT, redistributable BOOLEAN
)`;

/** Session-local staging table for `Store.upsertOutages`; times as epoch ms. */
export const CREATE_OUTAGE_STAGING = `
CREATE OR REPLACE TEMP TABLE outage_staging (
  seq BIGINT, source TEXT, asset_kind TEXT, area TEXT, area_to TEXT, kind TEXT, status TEXT, start_t BIGINT,
  end_t BIGINT, document_id TEXT, revision INTEGER, created_t BIGINT, asset_id TEXT, asset_name TEXT, psr_type TEXT,
  nominal_mw DOUBLE, available_mw DOUBLE, unavailable_mw DOUBLE, reason TEXT, licence TEXT, licence_attribution TEXT,
  licence_url TEXT, redistributable BOOLEAN
)`;
