# Effect of the 15-minute MTU

`gridlens analyse mtu-spread --area CZ [--from 2025-07-01] [--to 2026-01-01]`

## Question

The single day-ahead coupling (SDAC) moved from hourly to 15-minute market time units for delivery from
1 Oct 2025 (source in `docs/sources.md`). How did price variability and the spread of prices inside an hour change?

## Inputs

- Required: `price.dayAhead` per zone, over a range that spans the switch (2025-09-30T22:00Z) to compare both phases.

## Method

Per zone, phase (`before` / `after` the switch) and CET month, plus one `all` row per phase:

- number of periods, the period lengths seen, mean price and the standard deviation of the period prices;
- mean absolute step between adjacent periods (adjacent only: a gap breaks the chain);
- mean absolute step between the means of adjacent, fully covered UTC hours, which compares both phases on the same
  hourly footing;
- mean and maximum intra-hour spread (max − min inside one UTC hour) over hours with more than one period; empty
  before the switch, where every hour has one price.

## Limits

- The period-to-period step is not comparable across phases on its own (15-minute steps are smaller by construction);
  use the hourly step for that.
- Other changes around October 2025 (season, fuel prices, new capacity) are not separated from the MTU effect.
- The phase is decided by the period start, not by the resolution, so a zone that published 15-minute prices earlier
  is still `before` until the switch.
