# Price profile by wind and solar share

`gridlens analyse renewable-profile --area DE-LU [--from ..] [--to ..]`

## Question

How does the day-ahead price depend on the wind and solar share of load, and how does the daily price profile change
with it?

## Inputs

- Required, one zone: `price.dayAhead`, `generation.actual` for B16, B18 and B19, and `load.actual`.

## Method

Per UTC hour with a complete price, generation and load (hours with gaps are left out and counted in a note):

- share = (B16 + B18 + B19) / load, hourly means;
- the hour goes into a share bucket (default edges 0, 20, 40, 60, 80 %) and into its local hour of day in the zone's
  own time zone, so DST days put the right hours side by side (23 or 25 hours);
- per bucket: hours, mean price and mean price per local hour of day; overall: mean share and the Pearson
  correlation of share and price.

## Limits

- Correlation, not causation: demand, season and fuel prices move together with wind and solar output.
- Actual generation, not the forecast the market cleared on.
- One zone per run; compare zones by running it per zone.
