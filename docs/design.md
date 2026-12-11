# gridlens design

Authoritative technical description. Sessions S1–S7 implement it and keep it true: when the code has to differ, the
session changes this file in the same commit and says why.

Facts about APIs and markets come from `docs/sources.md`. Anything tagged *unverified* there must be checked before
code depends on it.

## 1. Scope

gridlens reads public European power-system and market data, stores it locally and analyses it.

- Backbone: ENTSO-E Transparency Platform (all European bidding zones).
- Optional adapters: Energy-Charts, Energinet, NESO, ODRÉ, Fingrid.
- Out of scope: bidding, activation, optimisation, settlement, forecasting models, any write access to a market system.

Three deliverables in one repository:

1. a TypeScript library (`src/`),
2. a CLI `gridlens` (`src/cli`),
3. a static dashboard (`web/`, built from exported data, no backend).

## 2. Repository layout

```
src/
  core/        series model, time, resolution, zones, licences, errors
  http/        fetch wrapper: retry, rate limit, period chunking
  sources/
    entsoe/    S2
    energy-charts/ energinet/ neso/ odre/ fingrid/    S4
  store/       DuckDB + Parquet (S3)
  cli/         commands (S1 shell, S3 real commands)
  analyses/    S5
  index.ts     public API (barrels with explicit named exports; `gridlens/core` is `core/index.ts` alone)
test/
  fixtures/<source>/   recorded or synthetic API responses
scripts/       clean, record-fixtures, smoke-cli, prepublish-check (+ prepublish-known.json)
web/           dashboard (S6), own package.json
docs/          design.md, sources.md, sessions.md, analyses/
```

## 3. Toolchain

- Node >= 20, ESM only (`"type": "module"`), TypeScript with `strict`, `noUncheckedIndexedAccess`,
  `noImplicitOverride`, `noFallthroughCasesInSwitch`, `module` / `moduleResolution` `NodeNext`, target ES2022.
  The published package runs on any Node >= 20; development needs Node ^20.19 or >= 22.12 because vitest 4 and
  Vite 8 require it. CI uses the current 20.x and 22.x, which satisfy both.
- `tsconfig.json` for type-checking everything, `tsconfig.build.json` for `src` -> `dist` with declarations.
- Scripts: `clean`, `typecheck`, `build`, `test`, `test:coverage`, `check` (pre-publication check, §12).
- Tests: vitest. No network in tests; every HTTP call goes through an injectable `fetch`.
- CI: GitHub Actions, `npm ci` -> typecheck -> build -> test -> CLI smoke test. Matrix ubuntu and windows on Node 20
  and 22, macOS on Node 22 only (private repository, macOS minutes are expensive). A `dashboard` job runs the `web/`
  tests and build on ubuntu and windows, a `check` job runs `npm run check` over the full history. Actions pinned to
  commit SHAs.
- Runtime dependencies stay few: `fast-xml-parser` (S2), `@duckdb/node-api` (S3). CLI arguments use `node:util`
  `parseArgs`. Anything else needs a reason written in the commit message.
- Windows must work: no shell-specific scripts, paths through `node:path`, line endings left to git.

## 4. Core model

### 4.1 Time

- All instants are UTC. In memory a point's time is epoch milliseconds (`number`); in JSON and the store it is an
  ISO 8601 string or `TIMESTAMPTZ`.
- A timestamp always marks the **start** of its period.
- Intervals are half-open `[start, end)`.
- `Resolution` is an ISO 8601 duration from a closed set: `PT1S`, `PT10S`, `PT1M`, `PT3M`, `PT5M`, `PT15M`, `PT30M`,
  `PT60M`, `P1D`, `P1M`, `P1Y`. Calendar resolutions (`P1D` and longer) are never treated as fixed lengths.
  `parseResolution` also accepts the aliases sources use (`PT1H` -> `PT60M`, `PT60S` -> `PT1M`, `PT24H` -> `P1D`).
  Adding `P1M` or `P1Y` clamps to the last day of a shorter month (31 Jan + P1M = 28/29 Feb).
- Local time is used only for display and for the delivery day. Conversion uses `Intl.DateTimeFormat` with IANA zone
  names; no date library.
- **Delivery day**: the day in `Europe/Brussels` time (CET/CEST), 00:00 to 24:00. `deliveryDay(date)` returns the UTC
  interval; it is 23 hours long on the spring DST day and 25 hours on the autumn one. Helpers return the number of
  periods for a resolution (92 / 96 / 100 quarter-hours).
- Zones outside CET (for example FI, GB, PT) have their own local day for display, but market data follows the CET
  delivery day.

### 4.2 Series

```ts
interface Series {
  source: SourceId;          // 'entsoe' | 'energy-charts' | ...
  metric: MetricId;
  area: string;              // zone code from the registry, e.g. 'DE-LU'; a sync area for frequency
  areaTo?: string;           // only for flows and exchanges; a zone code from the registry
  psrType?: string;          // production type, ENTSO-E code B01..B25
  resolution: Resolution;
  unit: Unit;                // 'EUR/MWh' | 'GBP/MWh' | 'MW' | 'MWh' | 'Hz' | '%'
  licence: Licence;
  points: Point[];           // sorted by t, no duplicates
}
interface Point { t: number; v: number | null }   // null = gap reported by the source
```

- One `Series` has exactly one resolution. When a source changes resolution (day-ahead prices PT60M -> PT15M on
  1 Oct 2025), the adapter returns several series, one per resolution segment.
- Helpers: `validateSeries`, `mergeSeries` (same key, later fetch wins), `sliceSeries`, `resample` (downsampling
  only: mean for prices, power and frequency, sum for energy), `findGaps`, `compareSeries` (the order adapters
  return, §5.1).
- `validateSeries` checks: a well-formed source id; a known metric, resolution and unit; `area` an exact zone code
  from the registry, or a synchronous area (`CE`, `NORDIC`, ...) for sync-area-scoped metrics (`frequency`);
  `areaTo` a zone code; the metric's shape (`areaTo` only for directional metrics, `psrType` B01..B25 only for metrics
  split by production type); a licence with an id and a `redistributable` flag; points sorted, without duplicates,
  values finite or `null`. Every `t` lies on its resolution grid: a whole multiple of the step since the Unix epoch
  for fixed resolutions (so PT15M points start at :00, :15, :30, :45 UTC), and the start of a day, month or year for
  calendar resolutions, in the CET delivery calendar or in the area's own time zone (Fingrid's months start at
  Helsinki midnight). A series never carries a raw EIC: adapters map EICs to zone codes or drop the data.

### 4.3 Metrics

| MetricId | Unit | Notes |
|---|---|---|
| `price.dayAhead` | EUR/MWh (GBP/MWh for GB) | |
| `load.actual` | MW | |
| `load.forecastDayAhead` | MW | |
| `generation.actual` | MW | one series per `psrType` |
| `generation.forecastWindSolar` | MW | psrType B16, B18, B19 |
| `capacity.installed` | MW | yearly |
| `flow.physical` | MW | `area` -> `areaTo` |
| `exchange.scheduled` | MW | `area` -> `areaTo` |
| `frequency` | Hz | `area` is a synchronous area: `CE`, `NORDIC`, `GB`, `IE` |
| `capacity.offeredDayAhead` | MW | `area` -> `areaTo`, cross-zonal capacity offered to the day-ahead market |
| `congestion.redispatchVolume` | MW | `area` -> `areaTo` (`area` = `areaTo` for internal redispatching); the published volumes summed per timestamp |

There is no `congestion.cost` metric: countertrading and congestion-management costs are left out until their
response structure is confirmed (`docs/sources.md` §1.1).

Outages are events, not series. `Outage` (`src/core/outage.ts`) holds: `source`, `assetKind` (`transmission`,
`generation`, `production`), `area` and for transmission `areaTo`, `kind` (`planned`, `forced`), `status` (`active`,
`cancelled`, `withdrawn`), `start`, `end` (UTC ms), `documentId`, `revision`, `createdAt`, `assetId`, `assetName`,
`psrType`, `nominalMw`, `availableMw` (lowest published), `unavailableMw` (`nominalMw - availableMw`, never negative),
`reason` and `licence`. One record per TimeSeries, and for transmission outages one per listed asset; a reason on
the TimeSeries wins over one on the document. The adapter returns every revision it receives;
`latestOutageVersions` keeps, per `documentId`, all records of the highest revision.

Unlike a series, an outage's `area` and `areaTo` may be a raw EIC: the adapter maps an EIC to a zone code when the
registry knows it (`findZoneByEic`) and otherwise keeps the EIC as published, because outage documents name control
areas and other domains that are not bidding zones, and dropping those records would lose events. Outages are not
checked by `validateSeries`; consumers that need zones filter on `getZone(area)`.

### 4.4 Licence

```ts
interface Licence {
  id: string;               // 'CC-BY-4.0', 'ENTSOE-TP', 'NESO-OD-1.0', 'etalab-2.0', 'RESTRICTED'
  attribution: string;      // text to show next to the data
  url?: string;
  redistributable: boolean; // may gridlens publish the values (dashboard, exports for the web)?
}
```

- Every adapter sets the licence on every series. Unknown means `redistributable: false`.
- `core/licence.ts` holds only the generic pieces (`Licence`, `UNKNOWN_LICENCE`, the gate). Each source's licence
  lives with its adapter: `ENTSOE_TP_LICENCE` in `sources/entsoe/params.ts` (exported from `gridlens`, no longer from
  `gridlens/core` since 0.1.0), the national ones in their adapter modules.
- ENTSO-E day-ahead prices are `redistributable: false` until the official terms are verified.
- Energy-Charts: read the `license` field of each response; do not assume CC BY for prices.
- `export --public` and the dashboard build refuse series that are not redistributable.
- One licence gate decides it: `isRedistributable(licences)` is true when the set is not empty and every licence has
  `redistributable: true`. `assertRedistributable` and the export use it; nothing else re-implements the rule.

### 4.5 Zone registry

Static data in `src/core/zones.ts`:

```ts
interface Zone {
  code: string;             // 'CZ', 'DE-LU', 'SE3', 'IT-NORD'
  name: string;
  eic: string;              // 16-character EIC code
  countries: string[];      // ISO 3166-1 alpha-2 codes the zone covers
  timeZone: string;         // IANA
  syncArea: 'CE' | 'NORDIC' | 'GB' | 'IE' | 'BALTIC' | 'ISOLATED';   // today, or on the zone's last day
  syncAreaHistory?: { syncArea: SyncArea; from?: string; to?: string }[];  // ISO date or instant, [from, to)
  validFrom?: string;       // first CET delivery day of the zone
  validTo?: string;         // first CET delivery day without the zone (exclusive)
  notes?: string;
}
```

- Lookup by code and by EIC (`getZone`, `findZoneByEic`); `listZones({ country, syncArea, at, includeHistorical })`
  lists current zones by default, all zones with `includeHistorical`, and the zones that existed at instant `at`
  (with their synchronous area then); `syncAreaAt(zone, at)` returns `undefined` when membership at that time is not
  recorded; neighbours (`BORDERS`) as a separate list of zone pairs.
- History is data, not code: former zones (for example DE-AT-LU) stay in the registry with `validTo`.
- Synchronous area can change in time (Baltic states joined CE in February 2025); model it as dated entries.
- EIC codes are validated in tests (length, character set and check character).
- Each historical fact needs a verified source in `docs/sources.md` before it is added.

### 4.6 Errors

One hierarchy rooted in `GridlensError`, each class with a stable `code`: `ConfigError` (missing key, invalid user
input or configuration, a query the adapter cannot serve), `HttpError` (status, URL without secrets),
`RateLimitError` (a subclass of `HttpError`), `NoDataError` (source answered "nothing for this query"), `ParseError`,
`LicenceError`. `NoDataError` is not a failure for the CLI: it reports an empty result.

Convention: anything data, files, the network, configuration or a user can cause throws a `GridlensError`. A broken
call that only a programming mistake can cause (an end before a start in a core helper, registering two adapters
with one id, merging series with different keys) throws the built-in `RangeError` or `TypeError`; callers do not
catch those. The rule is repeated in the docstring of `src/core/errors.ts`.

## 5. Source adapters and HTTP

```ts
interface SourceDescriptor {                       // static facts, one frozen object per adapter
  id: SourceId; name: string; homepage: string;
  keyEnv?: string;                                 // environment variable of the API key, when one is needed
  rateLimit: RateLimit;                            // recommended client-side limit
  licence: Licence;                                // default licence of the source's series
}
interface SourceAdapter {
  id: SourceId;
  descriptor: SourceDescriptor;
  capabilities(): Capability[];                    // metric x areas x resolutions
  fetch(query: SeriesQuery, ctx: FetchContext): Promise<Series[]>;
}
interface OutageSource {                           // only adapters that publish outages (ENTSO-E)
  fetchOutages(query: OutageQuery, ctx: FetchContext): Promise<Outage[]>;
}
interface SeriesQuery { metric: MetricId; area: string; areaTo?: string; psrType?: string; start: number; end: number }
interface FetchContext { http: Http; env: Record<string, string | undefined>; signal?: AbortSignal }
interface Http { request(req: HttpRequest): Promise<HttpResponse> }   // implemented by HttpClient
```

`SourceAdapter` stays series-only; `isOutageSource(adapter)` tells whether an adapter also implements
`OutageSource`. `OutageQuery` lives in `src/sources/types.ts` next to `SeriesQuery`.

### 5.1 Adapter contract

Every adapter behaves the same way, so callers can swap one for another:

- The query is validated first, before credentials are checked and before any request: an unknown metric or area,
  an `areaTo` or `psrType` the metric does not take (`metricShapeIssue`), a combination the adapter does not publish,
  or an empty or reversed period throws `ConfigError`. Only then does a missing key throw `ConfigError`.
- "No data" means the same everywhere: when no series remains, or every point of every series is `null`, the adapter
  throws `NoDataError`. A series with some values and some gaps is returned with its gaps.
- Series come back in one order (`compareSeries`): by source, metric, area, `areaTo`, `psrType` (absent first),
  then resolution, coarsest first, then the first timestamp.
- A source's own error report (an acknowledgement, a `success: false` body) is an `HttpError`; a body that cannot be
  read is a `ParseError`.

`test/contract.test.ts` checks these rules for every registered adapter.

`HttpClient` (`src/http`):

- wraps an injected `fetch` (global `fetch` by default);
- per-source rate limit (token bucket) with injectable clock and sleep, so tests run instantly; the limits come from
  the adapter descriptors;
- retry with exponential backoff and jitter on network errors, 429 and 5xx; honours `Retry-After`; gives up with
  `RateLimitError` instead of hammering (ENTSO-E extends its ban when a client keeps retrying);
- timeout through `AbortSignal`, armed on an injectable timer (`setTimer`, real `setTimeout` by default) and cancelled
  after each attempt, so timeout tests need no fake global clock;
- never puts a secret into an error message or log: query parameters named like tokens and auth headers are masked;
- `chunkPeriod(start, end, maxSpan)` splits long periods; adapters merge the parts;
- responses are read with `text()` or `bytes()`; parsing is the adapter's job.

Adapters are kept in an `AdapterRegistry` (`register` refuses a duplicate id or an adapter whose `descriptor.id`
differs from its `id`, `get`, `has`, `list`, `descriptors()`, `rateLimits()`). The registry imports no concrete
adapter. `src/sources/default.ts` is the composition root and the only module that names them all:
`createDefaultRegistry()` registers ENTSO-E and the national adapters, and `createHttpClient(registry, options)`
builds the `HttpClient` throttled to every registered descriptor's rate limit (explicit `options.rateLimits` win).
The CLI uses both. Which source ids exist is decided by the registry; `isSourceId` checks only the syntax.

Secrets come from the environment (`ENTSOE_API_TOKEN`, `FINGRID_API_KEY`), loaded from `.env` by the CLI only.
The library never reads files on its own.

## 6. ENTSO-E adapter (S2)

Base URL `https://web-api.tp.entsoe.eu/api`, overridable with `ENTSOE_API_URL`. Token in query parameter
`securityToken`. Periods as UTC `yyyyMMddHHmm`. Client-side limit well under 400 requests per minute.

| Metric | documentType | processType | Domains | Other |
|---|---|---|---|---|
| `price.dayAhead` | A44 | | `in_Domain` = `out_Domain` = zone | `contract_MarketAgreement.type=A01` |
| `load.actual` | A65 | A16 | `outBiddingZone_Domain` | |
| `load.forecastDayAhead` | A65 | A01 | `outBiddingZone_Domain` | |
| `generation.actual` | A75 | A16 | `in_Domain` | optional `psrType` |
| `generation.forecastWindSolar` | A69 | A01 | `in_Domain` | psrType B16, B18, B19 |
| `flow.physical` | A11 | | `in_Domain`, `out_Domain` | |
| `exchange.scheduled` | A09 | | `in_Domain`, `out_Domain` | |
| `capacity.installed` | A68 | A33 | `in_Domain` | optional `psrType` |

Parsing rules:

- XML through `fast-xml-parser`, with arrays forced for `TimeSeries`, `Period`, `Point`, `Reason`, `Available_Period`,
  `Asset_RegisteredResource`.
- Point time = period start + (position − 1) × resolution.
- curveType A03: a missing position repeats the previous value up to the period end. A01: missing position is a gap
  (`v: null`).
- A response may hold several resolutions: return one series per resolution.
- Day-ahead prices: where a zone publishes several resolutions for the same delivery day, keep PT60M before delivery
  day 1 Oct 2025 and PT15M from that day on, and document it.
- `Acknowledgement_MarketDocument` is checked on every response, including HTTP 200: "No matching data found" becomes
  `NoDataError`, anything else `HttpError` with the reason text.
- Requests longer than one year are chunked. More than 100 documents: page with `offset`.
- ZIP responses are detected by signature and unpacked by a small central-directory reader on `node:zlib`
  (`src/sources/entsoe/zip.ts`): stored and deflate entries only; ZIP64, encryption and multi-disk archives are
  rejected with `ParseError`.

Grid-coordination data. Every parameter is confirmed from public reference clients and linked in `docs/sources.md`
§1.1.

| Dataset | documentType | Domains | Other |
|---|---|---|---|
| `capacity.offeredDayAhead` | A31 | `out_Domain` = area, `in_Domain` = areaTo | `auction.Type=A01`, `contract_MarketAgreement.Type=A01` |
| `congestion.redispatchVolume` | A63 | `out_Domain` = area, `in_Domain` = areaTo | `businessType` A85 when area = areaTo, else A46 |
| Transmission outages | A78 | `out_Domain` = area, `in_Domain` = areaTo | optional `businessType`, `docStatus` |
| Generation-unit outages | A80 | `biddingZone_Domain` | optional `registeredResource`, `businessType`, `docStatus` |
| Production-unit outages | A77 | `biddingZone_Domain` | as A80 |

- Outages are fetched with `EntsoeAdapter.fetchOutages(query, ctx)` (the adapter is an `OutageSource`) and arrive
  as a ZIP of XML files, 200 documents per page.
- Redispatching TimeSeries (up and down, several actions) are summed per timestamp. ENTSO-E publishes redispatching
  per control area; the adapter sends the bidding-zone EIC, so zones with several TSOs (DE-LU, IT) may return no data.
- Countertrading (A91) and congestion-management costs (A92) are left out: their response structure is not confirmed.

No grid model, no security analysis, no capacity calculation: gridlens only reads what is published.

Implementation notes:

- In `generation.actual`, TimeSeries with `outBiddingZone_Domain.mRID` are consumption of a unit (pumping) and are
  dropped.
- Paging: the adapter asks for the next `offset` only when a page holds exactly the page size (100 TimeSeries, 200
  outage documents). An acknowledgement on a later page ends paging, since not every endpoint accepts `offset`, and
  so does a page whose first TimeSeries repeats the previous page's (an endpoint that ignores `offset`). A full page
  at the maximum offset (4800) throws `GridlensError` with code `ENTSOE_TRUNCATED` instead of dropping data.
- All pages of one chunk are converted together, so redispatching sums span pages. Elsewhere a later TimeSeries
  wins on the same timestamp, but a gap (`null`) never replaces a value.
- `fetch` accepts only `Publication_MarketDocument`, `GL_MarketDocument` and `Redispatch_MarketDocument` and
  `fetchOutages` only `Unavailability_MarketDocument`; anything else is a `ParseError`.
- Requests the adapter cannot serve (unknown metric or zone, a `psrType` or `areaTo` the metric does not take, an
  empty period) throw `ConfigError` before the token is checked and before any request (§5.1).
- The platform sends acknowledgements with HTTP 400 as well as 200. The adapter passes `okStatuses: [400]` to the HTTP
  client so it can read the reason; the token is masked in every error message.

Fixtures: until a token exists, fixtures are synthetic XML built from the public documentation and marked as such in
`test/fixtures/entsoe/README.md`. `scripts/record-fixtures.mjs` replaces them with real responses once
`ENTSOE_API_TOKEN` is set. The token never appears in a fixture.

## 7. Store (S3)

- `@duckdb/node-api` (pinned exactly; MIT; prebuilt bindings, no build step). The package declares no `engines`
  range; it runs on Node 24 on Windows locally and CI runs it on Node 20 and 22 on Windows, Linux and macOS.
- Database file `data/gridlens.duckdb` (gitignored) unless `--db` or `GRIDLENS_DB` says otherwise; `:memory:` for
  tests. Every connection runs with `TimeZone = 'UTC'`. `status`, `sql` and `export` open the file read-only, so `sql`
  cannot change the store, and several readers can run at once; `fetch` is the only writer. `sql` also runs without
  external access (no `COPY ... TO`, `read_csv`, extensions or URLs) and takes exactly one statement, so it cannot
  write files or export past the licence gate.
- One long table. `licence_attribution` and `licence_url` keep the rest of the `Licence` so an export can credit the
  source without the adapter descriptors:

```sql
CREATE TABLE points (
  source TEXT NOT NULL, metric TEXT NOT NULL, area TEXT NOT NULL,
  area_to TEXT NOT NULL DEFAULT '', psr_type TEXT NOT NULL DEFAULT '',
  resolution TEXT NOT NULL, unit TEXT NOT NULL,
  ts TIMESTAMPTZ NOT NULL, value DOUBLE,
  licence TEXT NOT NULL, redistributable BOOLEAN NOT NULL, fetched_at TIMESTAMPTZ NOT NULL,
  licence_attribution TEXT NOT NULL DEFAULT '', licence_url TEXT,
  PRIMARY KEY (source, metric, area, area_to, psr_type, resolution, ts)
);
```

- `ts` is the period start. Empty string instead of NULL in the key columns `area_to` and `psr_type`. `value` NULL is
  a gap the source reported; it still counts as stored.
- Upsert: every series is validated first (`assertValidSeries`), then all points of one call are written in one
  transaction (`INSERT ... ON CONFLICT DO UPDATE`); if the same point occurs twice in one call, the later series
  wins. A re-fetch replaces value, unit, licence and `fetched_at`.
- `store_meta` holds `schema_version` (2; migration 2 adds the outage tables, S5). Opening a store reads it. Writable: a missing version on a file with no
  tables (a new file) or an older version runs the ordered `MIGRATIONS` up to the current version in one transaction;
  migration n takes version n-1 to n. A file that has tables but no version is not a gridlens store: `ConfigError`.
  Read-only: any other version than the current one is a `ConfigError` asking to open the store writable once
  (`gridlens fetch`). A newer version is refused either way.
- `StoreReader` is the read side the export and the analyses depend on: `coverage()` and
  `readSeries(key, range?)`. `readSeries` takes an exact key (`areaTo` / `psrType` absent means none, not any),
  returns `undefined` when the series is not stored, and with a range keeps the points whose period start lies in
  `[start, end)`. `Store` implements it.
- `coverage` view, one row per series key: unit, first and last `ts`, number of points and of NULL values, licence,
  `redistributable` (true only if every point is), last `fetched_at`. When a series mixes licences, the reported
  licence is a non-redistributable one, so it explains the flag; otherwise it is the licence of the latest fetch.
  Points keep their own licence, so Parquet and CSV exports carry it per point; the JSON export names one licence per
  series (a known limit when a source changes between two redistributable licences).
- Outages (S5) live in `outages`, one row per record of §4.3, keyed by source, asset kind, document id, revision,
  area, area_to, asset id and window. Every revision is kept; a re-fetch of the same key replaces the row.
  `outage_fetches` records every window an outage fetch asked for, also when the source returned nothing.
  `readOutages(filter)` returns the records of a source, asset kind, area and border (`areaTo`) whose window overlaps
  a half-open range, by default only the highest revision of each document (`latestOnly: false` returns all).
  Outages carry their licence like points do.

### Incremental fetch

`fetch` turns its arguments (or a config file) into one job per area: `[from, to)` in UTC. For each job it reads
which parts of the range the store already covers and asks the adapter only for the rest; `--refetch` asks for the
whole range again. A stored point covers `[ts, ts + resolution)`; points of every resolution count, so a series that
changes from PT60M to PT15M has no seam. Calendar periods (P1D, P1M, P1Y) end at the next boundary in the area's time
zone when the point starts on one of its boundaries, otherwise in CET. A job without `psrType` counts points of every production type of the
metric and area. An adapter's `NoDataError` is an empty answer, not a failure; any other error fails that job (the
others still run; exit code 1). Known limits, accepted for now:

- A part of the range the source never fills (a period it does not publish) is asked for again on every run.
- After a fetch with `psrType`, a later fetch of the same range without `psrType` sees the range as covered.
- Long ranges go to the adapter as one request; splitting them to the source's limits is the adapter's job.
- Every gap inside the range is its own request.

Outage fetches (`fetch --outages <kind>`, S5) work the same way on `outage_fetches`: the parts of `[from, to)` no
recorded window covers are asked for, and the asked window is recorded even when the source has no outages in it. A
later revision of an outage in an already fetched window needs `--refetch`.

### Export

`gridlens export --format parquet|csv|json --out <dir> [--public]` writes into `<dir>` (created when missing). Earlier
`manifest.json`, `points.*` and `series/` there are replaced and other files are kept; if those names exist but there
is no gridlens manifest, the export refuses the directory and deletes nothing. The export is not atomic: if it fails
half-way, run it again.

- Parquet and CSV: `manifest.json` and one data file, `points.parquet` or `points.csv`, written by DuckDB `COPY`,
  with the columns of `points` (`area_to` and `psr_type` NULL instead of empty), sorted by key and `ts`. Parquet
  keeps `TIMESTAMPTZ`; CSV has ISO 8601 UTC text (`2025-01-01T00:00:00.000Z`).
- JSON: `manifest.json` and one file per series under `series/`, written by gridlens (not `COPY`), because the
  dashboard (S6) loads a series at a time.
- `--public`: only series whose every point is redistributable (`isRedistributable`, §4.4); the others are listed on
  stderr. If the store holds data and none of it is redistributable, the export fails with `LicenceError` and writes
  nothing. The included keys are decided once in TypeScript and handed to `Store.copyPoints(path, format, keys)`,
  which runs the `COPY` for exactly those keys; there is no second licence filter in SQL. The store has no public
  method that runs arbitrary SQL with external access.
- `exportStore` takes an `ExportSource`: a `StoreReader` that can also `copyPoints`.

**JSON export format, version 1.** This is the contract with the dashboard (S6). Times are ISO 8601 UTC with
milliseconds and mark period starts; optional fields are left out, never `null`. Any incompatible change raises
`version`. Readers ignore fields they do not know, so adding a field is not an incompatible change. The format's
types and constants live in `src/store/export-format.ts`, which imports no `node:` module, so the dashboard can use
them.

```jsonc
// manifest.json
{
  "format": "gridlens-export",
  "version": 1,
  "generatedAt": "2025-01-10T12:00:00.000Z",
  "public": true,                  // true with --public, else false
  "dataFormat": "json",            // "parquet" | "csv" | "json"
  // "data": "points.parquet",     // Parquet and CSV only: the data file
  "licences": [                    // distinct licences of the exported series, sorted by id
    { "id": "CC-BY-4.0", "attribution": "...", "url": "https://...", "redistributable": true, "sources": ["entsoe"] }
  ],
  "series": [                      // sorted by source, metric, area, areaTo, psrType, resolution
    {
      "file": "series/entsoe.price_dayAhead.CZ.PT60M.json",   // JSON only, relative, forward slashes
      "key": "entsoe|price.dayAhead|CZ|||PT60M",               // source|metric|area|areaTo|psrType|resolution
      "source": "entsoe", "metric": "price.dayAhead", "area": "CZ",
      // "areaTo": "DE-LU", "psrType": "B16",                  // when the series has them
      "resolution": "PT60M", "unit": "EUR/MWh",
      "licence": { "id": "CC-BY-4.0", "attribution": "...", "url": "https://...", "redistributable": true },
      "first": "2025-01-01T00:00:00.000Z", "last": "2025-01-31T23:00:00.000Z",
      "count": 744,                // stored points, null values included
      "nulls": 0
    }
  ]
}
```

A series file holds its manifest entry without `file`, plus `"points": [["2025-01-01T00:00:00.000Z", 87.5], ...]`:
pairs of period start and value (`null` for a reported gap), sorted by time, without the periods the store has no
point for. File names are `source.metric.area[.to-AREA][.psr-TYPE].resolution.json` with characters other than
`A-Z a-z 0-9 _ -` replaced by `_`; a name that would clash (also case-insensitively) gets `~2`, `~3`, ...

## 8. CLI

```
gridlens zones [--country CZ] [--sync-area CE] [--all] [--json]   # --all adds zones that no longer exist
gridlens sources [--json]
gridlens fetch --source entsoe --metric price.dayAhead --area CZ,DE-LU --from 2025-01-01 --to 2025-02-01
               [--area-to DE-LU] [--psr-type B16] [--tz Europe/Brussels] [--refetch] [--json]
gridlens fetch --config gridlens.config.json     # everything listed, only missing periods
gridlens status [--json]                          # coverage per series
gridlens sql "SELECT ..." [--format table|csv|json]
gridlens export --format parquet|csv|json --out <dir> [--public] [--json]
gridlens fetch --source entsoe --outages transmission|generation|production --area CZ [--area-to DE-LU]
               --from 2025-01-01 [--to 2025-02-01] [--tz ..] [--refetch] [--json]    # S5
gridlens analyse [--json]                         # list the analyses (S5)
gridlens analyse <name> [--area CZ,DE-LU] [--area-to DE-LU] [--from ..] [--to ..] [--tz Europe/Brussels]
               [--source entsoe] [--threshold 0.99] [--json] [--db <file>]
```

- Exit codes: 0 ok, 1 runtime error, 2 usage error.
- Commands are one table of name, help text and handler; argument parsing, `--json` output, tables, the `Io` type and
  the single usage-error class live in `src/cli/shared.ts`.
- `sources` lists the registered adapters from their descriptors: id, key variable, licence and name.
- `fetch --source` takes only a registered source id; anything else is a usage error.
- Human output on stdout, diagnostics on stderr, `--json` for machine output.
- Dates on the command line are UTC unless `--tz` is given. A plain date (`2025-01-01`) is midnight in that zone; an
  ISO instant with `Z` or an offset is taken as it is. `--to` defaults to the start of tomorrow, so a run fetches up to
  and including today.
- The store commands take `--db <file>`; otherwise `GRIDLENS_DB`, otherwise `data/gridlens.duckdb` in the working
  directory. The CLI loads `.env` from the working directory at start (`process.loadEnvFile`, Node 20.12 and later);
  variables already set in the environment win.
- Fetch config (`--config`): a JSON object. Top-level `from`, `to` and `timeZone` are defaults for every entry; each
  entry of `fetch` has `source`, `metric`, exactly one of `area` / `areas`, and optionally `areaTo`, `psrType`,
  `from`, `to`. Unknown fields are an error. `--tz` overrides the file's `timeZone`.
- `analyse` reads the store only (read-only open) and prints tables or, with `--json`, the full result. Its `--tz`
  defaults to `Europe/Brussels`, because analyses report CET delivery months; `fetch` defaults to UTC. Without
  `--from` an analysis uses all stored data; `--to` defaults to the end of today, as in `fetch`. An unknown analysis is a usage error (exit 2); missing data is
  a runtime error (exit 1) that names the series and the `gridlens fetch` command that stores it. Every result
  carries the licences of its inputs and is redistributable only when all of them are.

```json
{
  "timeZone": "Europe/Brussels",
  "from": "2025-01-01",
  "fetch": [
    { "source": "entsoe", "metric": "price.dayAhead", "areas": ["CZ", "DE-LU"] },
    { "source": "entsoe", "metric": "flow.physical", "area": "CZ", "areaTo": "DE-LU", "to": "2025-02-01" }
  ]
}
```

## 9. National adapters (S4)

Each adapter maps a source to the same `Series` model, sets the licence, respects the source's rate limit and has
recorded fixtures (these sources need no key except Fingrid, whose fixtures are synthetic until a key exists).

| Adapter | Metrics | Notes |
|---|---|---|
| `energy-charts` | price, generation, load, flows, frequency (CE) | per-response `license`; restricted prices are stored as not redistributable |
| `energinet` | price, generation (wind, solar), flows for DK1, DK2 | prices are not covered by Energinet's CC BY licence and are stored as not redistributable |
| `neso` | frequency (GB), demand, generation mix | fills the GB gap after 2021; demand settlement periods converted from Europe/London to UTC; `load.actual` is national demand `ND` as published (likely transmission demand, not total load; definition *unverified* in sources.md), and forecast rows are skipped |
| `odre` | load, day-ahead load forecast, generation mix and scheduled exchanges for FR | real-time dataset, a rolling window of recent months |
| `fingrid` | frequency (Nordic), load, generation (wind), cross-border | key in `x-api-key`; 1 request per 2 s; hourly before 2023-06-13, 15 min after; a row's own `endTime` sets its resolution |
| `jao` | not built (see below) | |

The `jao` adapter was checked last in S4 and not built: JAO's terms grant no open licence and forbid making the
content available to third parties, and the Publication Tool API documentation could not be read as public text.
The reason is recorded in `docs/sources.md`. Analysis 6 uses ENTSO-E offered capacity only.

The national adapters share their plumbing through `src/sources/common.ts`: `seriesMeta(source, query, licence,
extra)` builds the series metadata (unit MW unless `extra` says otherwise), `trimBaseUrl` normalises a base-URL option,
and the time constants `HOUR_MS` and `DAY_MS` come from `core/time.ts`.

A border or production type that an adapter does not publish is a `ConfigError`, raised before any request;
`NoDataError` stays reserved for "the source answered nothing". Energy-Charts borders are the exception: they depend
on the response, so a missing one is `NoDataError`.

A series' resolution is inferred from the step to the next point, so adapters classify points before trimming them to
the query interval, Energy-Charts asks for one hour past the query end, and Fingrid uses each row's `endTime`. A point
with no neighbour and no stated period takes the source's current resolution.

Frequency series use the synchronous area as `area` (`CE`, `GB`, `NORDIC`). Each adapter exports its descriptor
(`ENERGY_CHARTS_SOURCE`, ...) with its recommended client-side rate limit; `createHttpClient` reads them from the
registry. NESO answers `success: false` for a failed query; that is an `HttpError`.

Before writing an adapter the session opens the source's licence page, records the link in `docs/sources.md` and
drops the adapter if the licence forbids the intended use.

## 10. Analyses (S5)

Each analysis is a module in `src/analyses/` that takes series (or a store connection) and returns a typed result,
plus a write-up in `docs/analyses/<name>.md` with the method, the result and its limits.

1. Negative prices across Europe: count and share of periods per zone and month, relation to wind and solar share.
2. Effect of the 15-minute MTU: intra-hour price spread and volatility before and after 1 Oct 2025.
3. Price spreads between neighbouring zones and the direction of physical flows.
4. Frequency in three synchronous areas: distribution, time outside ±50 mHz and ±100 mHz, hour-boundary effects.
5. Renewable share and the daily price profile.
6. Capacity as a limit on trade: how often a border is used up to the offered capacity, and how that relates to the
   price spread across it. Uses ENTSO-E offered capacity (JAO data is not used, see §9).
7. Power margin per zone: forecast load against forecast generation and available capacity (installed capacity minus
   published outages), as a simple adequacy indicator with its limits stated.

S5 also adds outage records to the store (a second table) because analyses 6 and 7 need them.

Implemented as pure functions over `Series[]` and `Outage[]` (no DuckDB inside), loaded through `StoreReader` by the
registry in `src/analyses/registry.ts`, which picks one source per series (ENTSO-E unless `--source` says otherwise)
and states its choices in the result's `notes`. Write-ups: [docs/analyses/](analyses/README.md). Outages are used
only as published: the latest revision of each active document, never a grid model or a capacity calculation.

Analyses must run on fixtures in tests. Runs on real data are optional and depend on available keys.

## 11. Dashboard (S6)

Static Vite app in `web/` reading JSON produced by `gridlens export --public`. Views: zone map or tile map with
prices, generation mix, cross-border flows, frequency. Attribution for every source is shown. No map geometry under
AGPL or an unclear licence: a schematic tile map is the default.

- Styling with Tailwind CSS (current major version, through its Vite plugin), light and dark theme. No hand-written
  CSS framework.
- Charts with a ready-made library (Apache ECharts, imported per chart type to keep the bundle small): time series,
  stacked generation mix, price heat map, frequency histogram.
- The dashboard has its own `web/package.json`; its dependencies do not count against the "few runtime
  dependencies" rule of the library and CLI.
- It should look finished: consistent spacing and type scale, responsive layout, readable on a phone.
- Data layer (`web/src/data/`): parses export format v1 and ignores unknown fields, refuses other versions, and gates
  every series on its licence again in the client: a series whose licences are not all redistributable is hidden from
  every view and the footer, even inside a public export. Times stay UTC; local time and the CET delivery day (23, 24
  or 25 hours) are for display only. Mixed resolutions are merged with the finer one winning where they overlap.
- Data source, in this order: `?data=<url>` (a folder with `manifest.json`), `./data/` next to `index.html` when served
  over http(s), then the bundled sample (`web/sample/`, built from recorded keyless fixtures by `npm run sample`). The
  user can also open an export folder from disk. The build is a single classic script with relative paths, so `dist/` also opens from
  plain files (checked in S7: `web/dist/index.html` opened as `file://` in a headless Chromium renders the sample).

## 12. Quality rules

- No test touches the network or needs a key.
- DST and the PT60M -> PT15M change are covered in core, in the ENTSO-E adapter and in the store.
- No secrets, raw dumps or client names in the repository; `scripts/prepublish-check.mjs` (S7, `npm run check`)
  enforces it. It scans the working tree (tracked and untracked, not ignored files) and every commit of every ref for
  - secrets: ENTSO-E tokens, API-key headers and `*_API_KEY=` style assignments, private keys, GitHub / npm / AWS /
    model-provider keys, npm registry auth; committed `.env` files (except `.env.example`), `.duckdb` / `.parquet`
    files and anything under `data/`;
  - clean-room names (CLAUDE.md) in files and commit messages; only the files that state the rule may name them;
  - AI attribution lines in files and commit messages;
  - sources: every row of a `docs/sources.md` table with a status column has a link (or refers to a source above)
    unless it is *unverified*, *left out* or *not built*, and every host written in `src/**/*.ts` is listed there;
  - lockfiles: every `resolved` URL points at `https://registry.npmjs.org`.

  Working-tree findings fail the check. History is never rewritten: a history finding is reviewed and recorded in
  `scripts/prepublish-known.json` (commit prefix, rule, path, note), and only unrecorded ones fail. Exit codes 0 clean,
  1 findings, 2 the check could not run (also on a shallow clone); `--no-history` skips the history scan. The history
  scan reads paths from a name listing (so binary dumps count) and lines from the patches, with git's path quoting,
  diff prefixes and text conversion pinned; merge commits are not diffed, since the workflow rebases.
- Root and `web/` carry an `.npmrc` that pins the public npm registry, so a machine-wide mirror never ends up in the
  lockfiles.
- Commits in English, no AI attribution.
