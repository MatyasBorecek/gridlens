# Sources

Every piece of domain knowledge used in gridlens points to a public source listed here. Checked on 11 Dec 2026 unless
stated otherwise.

Status tags:

- **official**: read on the publisher's own page.
- **ref-impl**: taken from the source code of a public open-source client (not copied, only used as evidence of API
  behaviour).
- **secondary**: third-party article or documentation.
- **unverified**: not confirmed yet. Code must not depend on it until someone checks it and updates this file.

When a session uses a fact tagged *unverified*, it verifies it first, adds the link and changes the tag.

## 1. ENTSO-E Transparency Platform

| Fact | Status | Source |
|---|---|---|
| Base URL `https://web-api.tp.entsoe.eu/api` (keep it configurable) | ref-impl | https://github.com/EnergieID/entsoe-py/blob/master/entsoe/entsoe.py |
| Token: register, e-mail transparency@entsoe.eu with subject "Restful API access", then generate the token in account settings; takes days | secondary | https://github.com/rabinage/entsoe-api-node/blob/main/README.md |
| Token is sent as query parameter `securityToken`; `periodStart` / `periodEnd` are UTC `yyyyMMddHHmm` | ref-impl | entsoe.py (above) |
| Limit 400 requests per minute; HTTP 429 and a 10-minute ban when exceeded; retrying during the ban extends it | official (limit), secondary (ban) | https://transparencyplatform.zendesk.com/hc/en-us/articles/12783148966036-API-Rate-Limit-Part-1 , https://apis.io/rate-limits/entso-e/entso-e-rate-limits/ |
| One request covers at most one year; at most 100 TimeSeries or documents per response; `offset` paging | official | https://documenter.getpostman.com/view/7009892/2s93JtP3F6 |
| Request parameters per dataset (documentType, processType, domains), see `docs/design.md` §6 | ref-impl | entsoe.py (above) |
| psrType codes B01–B25 | ref-impl | https://github.com/EnergieID/entsoe-py/blob/master/entsoe/mappings.py |
| Bidding-zone EIC codes (every code in `src/core/zones.ts` cross-checked against the official list in S1) | official | https://eepublicdownloads.blob.core.windows.net/cio-lio/csv/Y_eicCodes.csv , https://www.entsoe.eu/data/energy-identification-codes-eic/ |
| EIC check character (16th character, weighted modulo-37 over the first 15) | official | https://www.entsoe.eu/data/energy-identification-codes-eic/ |
| Borders between bidding zones | ref-impl | https://github.com/EnergieID/entsoe-py/blob/master/entsoe/mappings.py |
| XML: TimeSeries > Period (`timeInterval`, `resolution`) > Point (`position`, value) | ref-impl | https://github.com/EnergieID/entsoe-py/blob/master/entsoe/series_parsers.py |
| curveType A01: every position present. A03: a missing position repeats the previous value | official (PDF) | https://eepublicdownloads.entsoe.eu/clean-documents/EDI/Library/cim_based/Introduction_of_different_Timeseries_possibilities__curvetypes__with_ENTSO-E_electronic_document_v1.4.pdf |
| "No matching data found" arrives as `Acknowledgement_MarketDocument`, often with HTTP 200 | ref-impl | entsoe.py (above) |
| Some document types return a ZIP of XML files | ref-impl | https://github.com/EnergieID/entsoe-py/blob/master/entsoe/parsers.py |
| One response can mix resolutions (PT15M, PT30M, PT60M) | ref-impl | entsoe.py (above) |
| Root element names: `Publication_MarketDocument` (prices, flows, exchanges, offered capacity), `GL_MarketDocument` (load, generation, installed capacity), `Unavailability_MarketDocument` (outages), `Redispatch_MarketDocument` (redispatching), `Acknowledgement_MarketDocument` | ref-impl | https://github.com/EnergieID/entsoe-py/blob/master/entsoe/parsers.py , https://github.com/BerriJ/entsoe-apy/tree/main/src/entsoe/xml_models |
| Generation TimeSeries with `outBiddingZone_Domain.mRID` are consumption (pumping); gridlens drops them from `generation.actual` | ref-impl | https://github.com/EnergieID/entsoe-py/blob/master/entsoe/parsers.py |
| Token in a Bearer header | unverified | |

### 1.1 Grid-coordination datasets (S2)

Confirmed from two public reference clients that agree: entsoe-py (https://github.com/EnergieID/entsoe-py/blob/master/entsoe/entsoe.py)
and entsoe-apy, whose request parameters come from the official ENTSO-E Postman collection (https://github.com/BerriJ/entsoe-apy/tree/main/misc/endpoints)
and whose XML models are generated from the official IEC 62325 schemas (https://github.com/BerriJ/entsoe-apy/tree/main/src/entsoe/xml_models).

| Fact | Status | Source |
|---|---|---|
| Offered day-ahead capacity: `documentType=A31`, `auction.Type=A01` (implicit), `contract_MarketAgreement.Type=A01` (day-ahead), `out_Domain` = from, `in_Domain` = to; root `Publication_MarketDocument` | ref-impl | entsoe.py (above), https://github.com/BerriJ/entsoe-apy/tree/main/src/entsoe/Market |
| Transmission outages: `documentType=A78`, `in_Domain` = to, `out_Domain` = from | ref-impl | entsoe.py (above), https://github.com/BerriJ/entsoe-apy/tree/main/src/entsoe/Outages |
| Generation-unit outages `A80`, production-unit outages `A77`: `biddingZone_Domain`, optional `registeredResource` (unit EIC) | ref-impl | entsoe.py (above), https://github.com/BerriJ/entsoe-apy/tree/main/src/entsoe/Outages |
| Outage filters: `businessType` A53 planned / A54 forced; `docStatus` A05 active / A09 cancelled / A13 withdrawn | ref-impl | entsoe.py (above), https://github.com/BerriJ/entsoe-apy/blob/main/src/entsoe/Outages/specific_params.py |
| Paging: `offset` in steps of the page size (100 TimeSeries, 200 outage documents), at most 4800 | ref-impl | https://documenter.getpostman.com/view/7009892/2s93JtP3F6 , https://github.com/EnergieID/entsoe-py/blob/master/entsoe/decorators.py |
| Outage responses are a ZIP of XML files, at most 200 documents per response, `offset` paging | ref-impl | https://github.com/EnergieID/entsoe-py/blob/master/entsoe/parsers.py , https://documenter.getpostman.com/view/7009892/2s93JtP3F6 |
| Outage XML: root `Unavailability_MarketDocument` with `revisionNumber`, `docStatus`, `Reason` (also on TimeSeries, as modelled by gridlens; not yet seen in a real response); TimeSeries with `businessType`, `start_DateAndOrTime.*`, `end_DateAndOrTime.*`, `production_RegisteredResource.*` (units) or `Asset_RegisteredResource` (transmission), `Available_Period` | ref-impl | https://github.com/BerriJ/entsoe-apy/blob/main/src/entsoe/xml_models/iec62325_451_6_outage_v4_1.py |
| Redispatching: `documentType=A63`, `businessType` A46 cross-border / A85 internal (`in_Domain` = `out_Domain`); root `Redispatch_MarketDocument`, quantities in `measurement_Unit.name` MAW | ref-impl | entsoe.py (above), https://github.com/BerriJ/entsoe-apy/blob/main/src/entsoe/xml_models/iec62325_451_7_redispatchdocument_v6_1.py |
| Redispatching is published per control area, not per bidding zone; for zones with several TSOs (DE-LU, IT) a bidding-zone request may return no data | ref-impl | entsoe.py (above) |
| Countertrading (A91) and congestion-management costs (A92): request parameters exist, but the response structure (cost units, aggregation per month or per action) is not confirmed by either client | **left out** | entsoe.py (above) |

### Licence

| Fact | Status | Source |
|---|---|---|
| TSOs release data under an open licence since 2019 | official | https://www.entsoe.eu/news/2019/02/01/tsos-increase-number-of-open-data-available-through-entso-e-s-transparency-platform/ |
| Free re-use applies to a "List of Data Available for Free Re-use" | official | https://annualreport2020.entsoe.eu/transparency-regulation |
| Day-ahead and intraday prices are not on that list; they belong to the power exchanges and re-use needs their agreement | secondary | https://speakerdeck.com/voltstack/can-you-republish-european-power-prices |
| Official Terms of Use text and attribution wording | unverified | |
| Platform home page, used as the licence and attribution link of ENTSO-E series | official | https://transparency.entsoe.eu/ |

Consequence: ENTSO-E prices are stored with `redistributable: false` until the official terms are read.

## 2. National and regional sources

| Source | Fact | Status | Source |
|---|---|---|---|
| Energy-Charts | API `https://api.energy-charts.info`, no key; endpoints `public_power`, `total_power`, `installed_power`, `price`, `cbet`, `cbpf`, `frequency`, `ren_share`, `signal` | official | https://api.energy-charts.info/ |
| Energy-Charts | CC BY 4.0 licence text, linked from every CC BY series | official | https://creativecommons.org/licenses/by/4.0/ |
| Energy-Charts | Default licence CC BY 4.0; day-ahead prices are CC BY only for some zones, others are for private and internal use; each response carries a `license` field | official | https://api.energy-charts.info/ |
| Energy-Charts | Rate limit 2 requests per minute with a burst of 4 (`/price` burst 2), per IP and endpoint; HTTP 429 with `Retry-After`; timestamps mark the period start | official | https://api.energy-charts.info/ |
| Energy-Charts | `/price` is CC BY 4.0 ("from Bundesnetzagentur \| SMARD.de") only for AT, BE, CH, CZ, DE-LU, DE-AT-LU, DK1, DK2, FR, HU, IT-North, NL, NO2, PL, SE4, SI; other zones "for private and internal use only"; the adapter reads `license_info` per response and stores anything not CC BY 4.0 as not redistributable | official | https://api.energy-charts.info/openapi.json |
| Energy-Charts | `/cbpf` and `/cbet` values are GW, positive values indicate an import; `/frequency` is RG Continental Europe measured in Freiburg at 1 s since 2022-05-01 | official | https://api.energy-charts.info/openapi.json |
| Energinet | API `https://api.energidataservice.dk/dataset/{name}?start&end&filter&sort&offset&limit`, no key; response `{total, records}`; `start`/`end` are Danish local time; each record has `...UTC` and `...DK` columns without an offset | official (probed) | https://www.energidataservice.dk/guides/api-guides |
| Energinet | Data is CC BY 4.0, credit "Source: Energinet (www.energidataservice.dk)"; **the CC BY licence does not cover DayAheadPrices, Elspotprices and ImbalancePrice**, so these are stored as not redistributable | official | https://www.energidataservice.dk/terms-and-conditions |
| Energinet | Rate limits are per dataset and not published as numbers; HTTP 429 says how many seconds to wait | official | https://www.energidataservice.dk/guides/api-guides |
| Energinet | `DayAheadPrices`: `TimeUTC`, `PriceArea`, `DayAheadPriceEUR`, 15 min, from 2025-10-01 | official (probed) | https://www.energidataservice.dk/tso-electricity/DayAheadPrices |
| Energinet | `ElectricityProdex5MinRealtime`: `Minutes5UTC`, `PriceArea`, `OffshoreWindPower`, `OnshoreWindPower`, `SolarPower`, `Exchange*` (GreatBelt, Germany, Netherlands, GreatBritain, Norway, Sweden) in MW at 5 min; positive exchange = import into the price area | official (probed) | https://www.energidataservice.dk/tso-electricity/ElectricityProdex5MinRealtime |
| NESO | CKAN API `https://api.neso.energy/api/3/action/` (`package_show`, `datastore_search`, `datastore_search_sql`), no key | official (probed) | https://www.neso.energy/data-portal/api-guidance |
| NESO | Limits: at most 1 CKAN request per second and at most 2 datastore requests per minute | official | https://www.neso.energy/data-portal/api-guidance |
| NESO | NESO Open Data Licence v1.0 (based on OGL v3.0), redistributable, attribution "Supported by National Energy SO Open Data" | official | https://www.neso.energy/data-portal/neso-open-licence |
| NESO | `system-frequency-data`: one resource per month, `dtm` (UTC) and `f` (Hz) at 1 s; newer months store `dtm` as text | official (probed) | https://www.neso.energy/data-portal/system-frequency-data |
| NESO | `historic-demand-data`: one resource per year; `SETTLEMENT_DATE` is the local date, settlement period 1 runs from 00:00 to 00:30, so clock-change days have 46 or 50 periods; `ND` is national demand in MW | official | https://www.neso.energy/data-portal/historic-demand-data |
| NESO | `ND` (national demand) is transmission-level demand without station load, pumped-storage pumping, exports and embedded wind and solar, so not total consumption; the dataset page has no field definitions (they are in its FAQ document) | unverified | https://www.neso.energy/data-portal/historic-demand-data/frequently_asked_questions_faq |
| NESO | The current year's demand file adds `FORECAST_ACTUAL_INDICATOR` (`A` actual, `F` forecast); older years lack the column | official (probed) | https://www.neso.energy/data-portal/historic-demand-data |
| NESO | Datastore SQL returns at most 32 000 rows per query; `DATETIME` of the generation mix is a `timestamp` column | official (probed) | https://www.neso.energy/data-portal/api-guidance |
| NESO | `historic-generation-mix`: `DATETIME` in UTC, half-hourly, MW per fuel (`GAS`, `COAL`, `NUCLEAR`, `BIOMASS`, `SOLAR`, `STORAGE`, `OTHER`, …) | official (probed) | https://www.neso.energy/data-portal/historic-generation-mix |
| ODRÉ | `https://odre.opendatasoft.com/api/explore/v2.1/catalog/datasets/eco2mix-national-tr/records`, no key; `{total_count, results}`; `date_heure` ISO with offset; 15-minute MW values; `limit` at most 100 | official (probed) | https://odre.opendatasoft.com/explore/dataset/eco2mix-national-tr/api/ |
| ODRÉ | Licence Ouverte / Open Licence v2.0 (Etalab), redistributable with attribution; publisher RTE | official | https://www.etalab.gouv.fr/wp-content/uploads/2017/04/ETALAB-Licence-Ouverte-v2.0.pdf |
| ODRÉ | Anonymous quota 50 000 API calls per month | official | https://odre.opendatasoft.com/ |
| ODRÉ | `ech_comm_*` are commercial (scheduled) exchanges; negative values are exports from France | official (probed) | https://odre.opendatasoft.com/explore/dataset/eco2mix-national-tr/information/ |
| Fingrid | Base `https://data.fingrid.fi/api`, key in header `x-api-key`; 10 000 requests per 24 h and 1 request per 2 s | official | https://data.fingrid.fi/en/instructions |
| Fingrid | Endpoints `/datasets`, `/datasets/{id}`, `/datasets/{id}/data`, `/data?datasets=`; response `data[] {datasetId, startTime, endTime, value}` plus `pagination` | official (probed) | https://data.fingrid.fi/en/datasets/177 |
| Fingrid | Query parameters `startTime`, `endTime`, `format`, `page`, `pageSize` (max 20 000), `sortBy`, `sortOrder` | secondary | https://github.com/sloul1/fingrid-opendata , https://github.com/cran/finnishgrid |
| Fingrid | CC BY 4.0, attribution "Source Fingrid / data.fingrid.fi, license CC 4.0 BY" | official | https://data.fingrid.fi/en/about |
| Fingrid | Dataset ids: frequency 177; consumption 124 / 193; production 74 / 192; wind 75 / 181; cross-border 60, 61, 55, 57 | official | https://data.fingrid.fi/en/datasets/{id} |
| Fingrid | 124 electricity consumption in Finland, MWh/h, 15 min (hourly before 2023-06-13) | official | https://data.fingrid.fi/en/datasets/124 |
| Fingrid | 75 wind power generation, MWh/h, 15 min (hourly before 2023-06-13) | official | https://data.fingrid.fi/en/datasets/75 |
| Fingrid | 177 frequency, real-time measurement in Hz, "updated every 3 minutes" | official | https://data.fingrid.fi/en/datasets/177 |
| Fingrid | Measured cross-border transmission, positive sign means transmission from Finland to the neighbour: 60 Finland–Northern Sweden (SE1), 61 Finland–Central Sweden (SE3), 55 Finland–Estonia (Estlink 1+2), 57 Finland–Northern Norway (NO4); hourly before 2023-06-13, 15 min after | official | https://data.fingrid.fi/en/datasets/60 , https://data.fingrid.fi/en/datasets/61 , https://data.fingrid.fi/en/datasets/55 , https://data.fingrid.fi/en/datasets/57 |
| Fingrid | `startTime` and `endTime` are UTC ISO 8601 with `Z`; all listed datasets are CC BY 4.0 | official | https://data.fingrid.fi/en/datasets/124 |

Candidate, not verified yet:

- ENTSO-E grid-coordination datasets: confirmed and built in S2 where listed in §1.1 below; countertrading (A91)
  and congestion-management costs (A92) are left out (see there).

Sources left out on purpose:

- Nord Pool, electricityMaps: licence does not allow publication.
- Elexon: licence not verified.
- JAO Publication Tool (checked in S4, not built): the JAO terms of use grant no open licence, only a limited,
  non-sublicensable right of "Legitimate Use"; content may not be sold, commercialised or made available to third
  parties without JAO's written consent, automated scraping is forbidden, and market data may carry third-party
  rights. The Publication Tool API documentation is rendered in the browser and could not be read as a public text,
  so its data model cannot be taken from public documentation either. https://www.jao.eu/terms-conditions ,
  https://publicationtool.jao.eu/core/api
- SMARD, Statnett: unofficial endpoints.
- electricitymaps-contrib `world.geojson`: AGPL-3.0, not compatible with the plan.

## 3. Market and system facts

| Fact | Status | Source |
|---|---|---|
| SDAC moved to a 15-minute market time unit for delivery day 1 Oct 2025 | official | https://nemo-committee.eu/assets/files/15-minute-mtu-in-sdac-was-implemented.pdf , https://www.ote-cr.cz/en/about-ote/ote-news/market-coupling-steering-committee-confirms-go-live-of-15-minute-mtu-in-sdac-on-trading-day-30-september-2025-for-delivery-day-1-october-2025 |
| The SDAC delivery day runs 00:00–24:00 CET/CEST; DST days have 23 or 25 hours | official | https://www.nordpoolgroup.com/493118/globalassets/exchange-info-attachment-archive/change-to-summer-time-2019.pdf , https://www.nordpoolgroup.com/en/trading/Operational-Message-List/2018/10/reminder-daylight-saving-time-sunday-28th-october , https://www.ote-cr.cz/en/about-ote/ote-news/the-time-change-in-the-cs-ote-on-march-29th-2026.doc |
| DE-AT-LU split into DE-LU and AT for delivery day 1 Oct 2018 | official | https://www.epexspot.com/sites/default/files/download_center_files/181001_EPEXSPOT_Press_Release_Split-DE-AT.pdf , https://www.jao.eu/news/go-live-congestion-management-german-austrian |
| I-SEM go-live 1 Oct 2018 | unverified (not used: the IE-SEM zone has no `validFrom`) | |
| Italian zones changed in 2021 (Calabria created, Rossano removed) | unverified | |
| GB stopped publishing on the Transparency Platform in 2021 | unverified | |
| Ukraine and Moldova synchronised with continental Europe on 16 Mar 2022 | official | https://entsoe.eu/news/2022/03/16/continental-europe-successful-synchronisation-with-ukraine-and-moldova-power-systems/ |
| Baltic states synchronised with continental Europe on 9 Feb 2025 at 14:05 EET (12:05 UTC) | official | https://www.entsoe.eu/news/2025/02/09/entso-e-confirms-successful-synchronization-of-the-continental-european-electricity-system-with-the-systems-of-the-baltic-countries/ |
| Synchronous area of each zone (CE, Nordic, GB, IE, Baltic) | secondary | https://en.wikipedia.org/wiki/Synchronous_grid_of_Continental_Europe , https://en.wikipedia.org/wiki/Synchronous_grid_of_Northern_Europe |
| Core flow-based go-live for delivery 9 Jun 2022; Nordic flow-based for delivery 30 Oct 2024 | unverified | |
| SDAC harmonised price limits (+4000 / −500 EUR/MWh, later changes) | unverified; do not hard-code | |
| Nominal frequency 50 Hz in the European synchronous areas; SOGL standard frequency range CE ±50 mHz, Nordic ±100 mHz, GB and IE/NI ±200 mHz (Regulation (EU) 2017/1485, Art. 127 and Annex III). Used only as context: the analysis bands are parameters | secondary (EUR-Lex unreachable; legal-text mirrors) | https://gesetze.legal/eu/vo_eu_2017_1485/127 , https://gesetze.legal/eu/vo_eu_2017_1485/anhang_iii , https://legislation.gov.uk/eur/2017/1485/annex/III/data.xht |
| Deterministic frequency deviations around the full hour, linked to hourly schedule changes | official (from search results; PDFs not opened) | https://eepublicdownloads.entsoe.eu/clean-documents/pre2015/publications/entsoe/120222_Deterministic_Frequency_Deviations_joint_ENTSOE_Eurelectric_Report__Final_.pdf , https://consultations.entsoe.eu/system-development/deterministic_frequency_deviations_report/user_uploads/report_deterministic_frequency_deviations_final-draft-for-consultation.pdf |
| Time zones of bidding zones (WET: GB, IE, PT; EET: FI, EE, LV, LT, RO, BG, GR, UA, MD; CET: others) | ref-impl | https://github.com/EnergieID/entsoe-py/blob/master/entsoe/mappings.py |

Left out of the zone registry in S1 because they could not be verified from a public source (add them only with a
source):

- I-SEM go-live date (IE-SEM has no `validFrom`).
- Italian 2021 zone change (IT-CALA created, IT-ROSN removed): IT-CALA is listed without `validFrom`, IT-ROSN is not listed.
- GB leaving the Transparency Platform in 2021: GB is listed without an end date.
- Flow-based go-live dates and SDAC price limits: not used by code.
- UA borders other than the ones in entsoe-py; zones UA-BEI, XK, the Italian virtual zones, TR, BY, RU, Kaliningrad,
  MT and CY.
- Synchronous area of UA and MD before 16 Mar 2022 (recorded as unknown).

## 4. Software

| Fact | Status | Source |
|---|---|---|
| `@duckdb/node-api` is the current DuckDB client for Node; the old `duckdb` package is deprecated; prebuilt binaries for Windows, Linux, macOS | official | https://duckdb.org/docs/stable/clients/node_neo/overview , https://www.npmjs.com/package/@duckdb/node-api |
| `@duckdb/node-api` 2.0.1-r.1 declares no `engines` range; MIT; prebuilt bindings per platform (`@duckdb/node-bindings-win32-x64` etc.). Runs on Node 24 / Windows 11 locally; CI runs it on Node 20 and 22 on Windows, Linux and macOS | verified (S3: package metadata, local run, CI matrix) | https://www.npmjs.com/package/@duckdb/node-api , `.github/workflows/ci.yml` |
| `fast-xml-parser` v5, MIT | official | https://www.npmjs.com/package/fast-xml-parser |
| Existing Node clients (`entsoe-api-node`, `entsoe-api-client`) have no storage, CLI or cross-source model | official (package pages) | https://www.npmjs.com/package/entsoe-api-node , https://www.npmjs.com/package/entsoe-api-client |
