# gridlens

TypeScript library, CLI and static dashboard for public European power-grid and market data.

- **One time-series model across sources.** Timestamps in UTC, explicit resolution (PT15M, PT30M, PT60M, seconds for
  frequency), resolution changes over time (the switch of day-ahead markets to 15-minute periods on 1 October 2025),
  and the CET delivery day independent of local time.
- **Bidding-zone registry** with EIC codes, time zones, synchronous areas and history (the DE-AT-LU split, Italian
  zones, the Baltic synchronisation).
- **CLI with a local DuckDB store.** Download years of data, fetch only missing ranges, query in SQL, export to
  Parquet, CSV or JSON.
- **Ready-made analyses**, from negative prices to power margin per zone (see [docs/analyses](docs/analyses/README.md)).
- **Licences in code.** Every series carries its licence and a `redistributable` flag. Public exports and the
  dashboard take redistributable series only.

The project only reads and analyses published data. It has no bidding, activation, optimisation or settlement logic,
no grid model and no capacity calculation.

## Quick start

Needs Node.js 20 or newer. Works on Windows, Linux and macOS.

```powershell
git clone <this repository> gridlens
cd gridlens
npm ci
npm run build
node dist/cli/index.js --help
```

`npm link` puts `gridlens` on your `PATH`; the examples below use that name. Without it, run
`node dist/cli/index.js` instead.

The store is `data/gridlens.duckdb` in the working directory unless you pass `--db <file>` or set `GRIDLENS_DB`.

## CLI examples

Energy-Charts needs no key, so these run as they are.

```powershell
gridlens sources
gridlens zones --country DE
```

Day-ahead prices and load for two zones over the October 2025 DST change (plain dates are read in `--tz`, which
defaults to UTC for `fetch`):

```powershell
gridlens fetch --source energy-charts --metric price.dayAhead --area DE-LU,CZ --from 2025-10-25 --to 2025-10-28 --tz Europe/Brussels
gridlens fetch --source energy-charts --metric load.actual --area DE-LU --from 2025-10-25 --to 2025-10-28 --tz Europe/Brussels
```

Running the same `fetch` again downloads only what is missing; `--refetch` downloads the range again. Many jobs can
live in a JSON file passed with `--config`.

What the store holds, and a query over it:

```powershell
gridlens status
gridlens sql "SELECT area, round(avg(value),1) AS mean_eur_mwh, min(value) AS min, max(value) AS max FROM points WHERE metric = 'price.dayAhead' GROUP BY area ORDER BY area"
```

Analyses (without a name, `analyse` lists them):

```powershell
gridlens analyse
gridlens analyse negative-prices --area DE-LU,CZ
```

Export the redistributable series for the dashboard or for others:

```powershell
gridlens export --public --format json --out data/export
```

`--format parquet` and `--format csv` work the same way. Without `--public`, the export also contains series whose
licence does not allow redistribution; keep those to yourself.

Exit codes: 0 ok, 1 runtime error, 2 usage error. Most commands take `--json` for machine-readable output.

## Dashboard

A static site in `web/` (Vite, Tailwind CSS, ECharts) with no backend: a zone map with prices, generation mix, flows
and frequency.

```powershell
cd web
npm ci
npm run build
```

Open `web/dist/index.html` straight from disk; it works from `file://` and shows a bundled sample. To show your own
data, either click **Open export** and pick a folder written by `gridlens export --public --format json`, or serve
`web/dist` with an export copied to `web/dist/data/`, or pass `?data=<url of an export>`. `npm run dev` starts the
development server.

## Data sources and licences

| Source | Coverage | Key | Licence | Attribution |
|---|---|---|---|---|
| [ENTSO-E Transparency Platform](https://transparency.entsoe.eu/) | all European bidding zones | token | ENTSO-E terms of use; stored as not redistributable | ENTSO-E Transparency Platform |
| [Energy-Charts](https://api.energy-charts.info/) (Fraunhofer ISE) | most of Europe, Continental Europe frequency | none | CC BY 4.0; day-ahead prices only for some zones, the rest is stored as not redistributable | Energy-Charts, Fraunhofer ISE; prices "Bundesnetzagentur \| SMARD.de" |
| [Energinet Energi Data Service](https://www.energidataservice.dk/) | DK1, DK2 | none | CC BY 4.0, except day-ahead and imbalance prices | Source: Energinet (www.energidataservice.dk) |
| [NESO Data Portal](https://www.neso.energy/data-portal) | GB, GB frequency | none | NESO Open Data Licence v1.0 | Supported by National Energy SO Open Data |
| [ODRÉ éCO2mix](https://odre.opendatasoft.com/) | FR | none | Licence Ouverte 2.0 (Etalab) | RTE, ODRÉ |
| [Fingrid Open Data](https://data.fingrid.fi/) | FI, Nordic frequency | API key | CC BY 4.0 | Source Fingrid / data.fingrid.fi, license CC 4.0 BY |

The adapter reads the licence of each response where the source states one, and every stored series keeps it.
`gridlens sources` prints the licence and redistributability per source. Sources left out on purpose (Nord Pool,
electricityMaps, JAO, Elexon, SMARD, Statnett) and the reasons are in [docs/sources.md](docs/sources.md), which also
links a public source for every domain fact the code relies on.

## API keys

Keys live only in `.env` in the working directory. `.env` is gitignored; never commit it. Copy
[.env.example](.env.example) to `.env` and fill in what you have:

```
ENTSOE_API_TOKEN=...
FINGRID_API_KEY=...
```

- **ENTSO-E token.** Register on the [Transparency Platform](https://transparency.entsoe.eu/), then e-mail
  transparency@entsoe.eu with the subject "Restful API access". Once access is granted,
  generate the token in your account settings. This takes a few days. `ENTSOE_API_URL` optionally overrides the
  API base URL.
- **Fingrid key.** Register on [data.fingrid.fi](https://data.fingrid.fi/) for a free API key; it is sent in the
  `x-api-key` header. The API allows one request every two seconds; the adapter keeps to that.

Energy-Charts, Energinet, NESO and ODRÉ need no key.

## Library

```ts
import { createDefaultRegistry, Store } from 'gridlens';
import { getZone, listZones } from 'gridlens/core';
```

The package exports the source adapters, the store, the analyses and, under `gridlens/core`, the time-series model,
resolutions, the delivery day and the zone registry. See [docs/design.md](docs/design.md).

## Development

```powershell
npm run typecheck
npm test
npm run check
```

Tests use recorded responses of the public APIs and never touch the network. They cover DST transitions and
resolution changes. `npm run check` is the pre-publication check: it scans the working tree and the git history for
keys and tokens, forbidden names, AI-attribution lines, unlisted source hosts and domain facts without a source link
(see [docs/design.md](docs/design.md) §12). The dashboard has its own `npm test` and `npm run build` in `web/`.

- Roadmap: [PLAN.md](PLAN.md) (Czech)
- Specification: [docs/design.md](docs/design.md)
- Sources: [docs/sources.md](docs/sources.md)
- Changes: [CHANGELOG.md](CHANGELOG.md)

The repository is private. Data stays under the licences of its publishers.
