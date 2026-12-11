# ENTSO-E test fixtures

Every file here is **synthetic**: hand-built to the shape of the public ENTSO-E Transparency Platform XML schemas,
with made-up values and document ids. None is a recording of real platform data and none holds an API token. Each
file starts with a comment that says so.

The shapes follow the public documentation and reference clients listed in `docs/sources.md` (§1 and §1.1): root
element, `TimeSeries`, `Period` with `timeInterval` and `resolution`, `Point` with `position` and the value tag, and
for outages `Unavailability_MarketDocument` with `Available_Period`.

| File | Covers |
|---|---|
| `price-dayahead-de-lu-resolution-change.xml` | A44, PT60M and PT15M on 1 Oct 2025, A03 forward fill |
| `load-actual-cz-spring-dst.xml` | A65 actual, spring DST day (92 quarter-hours), A01 gap |
| `load-forecast-cz-autumn-dst.xml` | A65 forecast, autumn DST day (25 hours) |
| `generation-actual-at.xml` | A75 per psrType, consumption TimeSeries (dropped) |
| `generation-forecast-wind-solar-de-lu.xml` | A69 per psrType |
| `capacity-installed-fr.xml` | A68, yearly resolution |
| `flow-physical-cz-de-lu.xml`, `exchange-scheduled-cz-de-lu.xml`, `capacity-offered-cz-de-lu.xml` | A11, A09, A31 per border |
| `redispatch-cz-internal.xml` | A63, several TimeSeries summed |
| `outage-*.xml` | A80 and A78 outages, revisions and a cancellation; the tests pack them into a ZIP |
| `ack-no-data.xml`, `ack-too-many.xml` | Acknowledgement documents |

To check a shape against the real platform, run `node scripts/record-fixtures.mjs` with `ENTSOE_API_TOKEN` set. It
writes to `data/entsoe-recordings/`, which is gitignored. Do not copy recordings here: raw dumps are not committed.
Build a small synthetic fixture from them instead and keep the "SYNTHETIC" comment.
