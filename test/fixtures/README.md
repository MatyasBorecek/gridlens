# Test fixtures

Small, trimmed responses of public APIs, used by the tests instead of the network. Licences and sources are listed in
`docs/sources.md`. Synthetic fixtures are hand-built in the documented response shape, carry a top-level `"_synthetic"`
key and contain no real data.

| File                                         | Kind      | Origin and licence                                                      |
| -------------------------------------------- | --------- | ----------------------------------------------------------------------- |
| `energy-charts/public_power_de.json`         | real      | Energy-Charts `/public_power`, CC BY 4.0 (Fraunhofer ISE)               |
| `energy-charts/public_power_fr.json`         | real      | Energy-Charts `/public_power`, CC BY 4.0 (Fraunhofer ISE)               |
| `energy-charts/price_de_lu.json`             | real      | Energy-Charts `/price`, `license_info` CC BY 4.0 (SMARD)                |
| `energy-charts/cbpf_de.json`                 | real      | Energy-Charts `/cbpf`, CC BY 4.0 (Fraunhofer ISE)                       |
| `energy-charts/frequency.json`               | real      | Energy-Charts `/frequency`, CC BY 4.0 (Fraunhofer ISE)                  |
| `energy-charts/price_es_synthetic.json`      | synthetic | shape of `/price` for a zone whose prices are not openly licensed       |
| `energinet/prodex_dk1.json`                  | real      | Energi Data Service `ElectricityProdex5MinRealtime`, CC BY 4.0          |
| `energinet/dayahead_dk1_synthetic.json`      | synthetic | shape of `DayAheadPrices`; the prices themselves are not openly licensed |
| `odre/eco2mix_fr.json`                       | real      | ODRÉ `eco2mix-national-tr`, Licence Ouverte / Etalab 2.0 (RTE)          |
| `neso/demand_sql_2025-03-30.json`            | real      | NESO Historic Demand Data, NESO Open Data Licence                       |
| `neso/generation_mix_sql.json`               | real      | NESO Historic Generation Mix, NESO Open Data Licence                    |
| `neso/frequency_sql.json`                    | real      | NESO System Frequency Data, NESO Open Data Licence                      |
| `neso/package_demand.json`                   | real      | NESO CKAN `package_show`, trimmed to two resources                      |
| `neso/package_frequency.json`                | real      | NESO CKAN `package_show`, trimmed to two resources                      |
| `fingrid/consumption_synthetic.json`         | synthetic | shape of Fingrid open data `/datasets/{id}/data` (needs an API key)     |
