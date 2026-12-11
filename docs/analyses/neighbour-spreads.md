# Price spreads and flows to neighbours

`gridlens analyse neighbour-spreads --area CZ [--area-to DE-LU]`

## Question

How far apart are the day-ahead prices of a zone and its neighbours, how often do they converge, and do physical
flows run from the cheaper to the dearer zone?

## Inputs

- Required: `price.dayAhead` of the zone and of at least one neighbour.
- Optional: `flow.physical` in both directions of each border.
- Neighbours are the zone's borders in the zone registry plus every border with a stored physical flow; a neighbour
  without stored prices is skipped (with `--area-to` it is reported instead).

## Method

Per border and UTC hour, using only hours fully covered by both price series:

- spread = price(to) − price(from); mean spread, mean absolute spread and the share of hours with |spread| below
  0.01 (converged);
- net flow = flow(from → to) − flow(to → from); a direction without any stored series counts as zero (a note says
  so);
- hours where the net flow runs from the cheaper to the dearer zone, hours where it runs the other way (adverse), and
  the Pearson correlation of spread and net flow.

## Limits

- Physical flows include loop and transit flows, so adverse flows are expected on meshed borders and are not a sign
  of a market error.
- Prices in different currencies (GBP vs EUR) are not compared; the border is reported in a note.
- Flow-based market coupling links many borders at once; a bilateral view cannot explain all spreads.
