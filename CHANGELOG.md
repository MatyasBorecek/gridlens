# Changelog

All notable changes to gridlens. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
the project uses [semantic versioning](https://semver.org/).

## 0.1.0 - 2026-12-11

First version. Not published to npm; the repository is private.

### Added

- Core: time-series model in UTC, resolutions (PT15M, PT30M, PT60M, calendar periods, seconds), the CET delivery day
  across DST, resampling and gap finding, metric catalogue, licences with a `redistributable` flag, EIC check, and a
  bidding-zone registry with synchronous areas, borders and history.
- HTTP layer: retries with backoff, per-source rate limits, request timeouts, splitting of long ranges.
- ENTSO-E Transparency Platform adapter: day-ahead prices, load and its forecast, generation per production type,
  wind and solar forecast, cross-border flows and scheduled exchanges, installed capacity, offered capacity,
  generation, production and transmission outages, and redispatching. Countertrading (A91) and congestion-management
  costs (A92) are left out because their response structure is not confirmed in public documentation.
- National adapters: Energy-Charts, Energinet, NESO, ODRÉ and Fingrid, each with per-series licences.
- DuckDB store with incremental fetch, outage store, schema checks, and export to Parquet, CSV and JSON
  (`--public` for redistributable series only).
- CLI `gridlens`: `zones`, `sources`, `fetch`, `status`, `sql`, `export`, `analyse`.
- Seven analyses with write-ups in `docs/analyses/`: negative prices, 15-minute MTU spreads, neighbour spreads,
  frequency, renewable profile, border capacity, power margin.
- Static dashboard in `web/` (Vite, Tailwind CSS, ECharts) that opens from `file://`, from a served `data/` folder,
  from `?data=<url>`, or from an export folder picked on disk.
- `npm run check`: pre-publication check of the working tree and the git history for keys and tokens, forbidden
  names, AI-attribution lines, source hosts missing from `docs/sources.md` and unverified facts. Runs in CI.
- `HttpClientOptions.setTimer`: injectable timer for request timeouts.
- `HOUR_MS` and `DAY_MS` in `gridlens/core`.
- README, this changelog.

### Changed

- **Breaking:** `ENTSOE_TP_LICENCE` moved from `gridlens/core` to the ENTSO-E adapter. Import it from `gridlens`
  instead of `gridlens/core`.
- National adapters share their series metadata and base-URL handling (`seriesMeta`, `trimBaseUrl`).
- Lockfiles resolve packages from the public npm registry; root and `web/` carry an `.npmrc` that pins it.

### Fixed

- `gridlens analyse` repeated a licence id in the table footer when series shared it under different attributions; it now names each id once.

### Not built

- JAO Publication Tool: its terms grant no open licence and its API documentation could not be read as a public
  text. Details in `docs/sources.md`.

