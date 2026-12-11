# Dashboard sample data

The dashboard opens this sample when no other export is given, so it works straight after checkout, without API keys
and without a network.

- `recordings/` holds recorded responses of keyless public APIs, one file per source, keyed by request URL. They are
  test fixtures, not raw dumps: only the requests listed in `scripts/sample-queries.mjs` are kept.
- `export/` is what `gridlens export --public --format json` writes when those recordings are loaded into an
  in-memory store. The build bundles it into `sample-data.js`.

## What it holds

Data from 24 to 28 October 2025 (UTC), so it includes the 25-hour delivery day of 26 October, and German day-ahead
prices from 29 September, so it crosses the PT60M -> PT15M change of 1 October 2025.

| Source | Series | Licence |
|---|---|---|
| Energy-Charts (Fraunhofer ISE) | day-ahead prices of 12 zones, load and generation of 8 countries, physical flows, CE frequency | CC BY 4.0 |
| Energinet | DK1 generation and flows | CC BY 4.0 |
| NESO | GB load, generation and frequency | NESO Open Data Licence |

Every series in the export is redistributable; the manifest lists the attribution of each licence and the dashboard
shows it in its footer.

## What is missing

- **SE3 prices**: Energy-Charts marks them as not redistributable, so the public export leaves them out.
- **DK2 (Energinet)**: the API answered with HTTP 429 while recording, so DK2 has only Energy-Charts prices.
- **France (ODRÉ)**: the queries returned no data for the window, so France has Energy-Charts series only.
- **ENTSO-E, Fingrid**: they need an API key, and the sample stays keyless.

## Rebuild

From the repository root, `npm run build` first (the scripts use the built library). Then in `web/`:

```sh
npm run sample          # recordings -> export, offline
npm run sample:record   # re-record from the live APIs (network), then run `npm run sample`
```
