# Power margin indicator

`gridlens analyse power-margin --area CZ [--from ..] [--to ..]`

## Question

A rough, public-data indicator of how much dispatchable capacity is left after load: per hour, installed capacity of
the non-wind, non-solar production types, minus capacity published as unavailable in unit outages, plus the wind and
solar forecast, minus the load forecast.

## Inputs

- Required: `load.forecastDayAhead` and `capacity.installed` (any production type other than B16, B18, B19).
- Optional: `generation.forecastWindSolar` for B16, B18, B19 (a missing type counts as zero) and stored unit outages
  (`gridlens fetch --source entsoe --outages production --area CZ --from ...`, or `generation`).

## Method

- Installed capacity is yearly (P1Y); each hour takes the latest value at or before it, so the analysis reads all
  installed-capacity points regardless of `--from`. A production type with no value at or before an hour counts as
  zero there (a note names it).
- Outages: only active, latest-revision records of the zone. Wind and solar unit outages are left out because their
  output is already in the forecast; outages of a type without installed capacity are left out too, since nothing
  was added for it (a note gives the number).
- Production units or generation units, per hour: an hour that any production-unit outage touches uses the
  production-unit outages, any other hour the generation-unit outages. A generation unit belongs to a production
  unit, so both together would count the same capacity twice. `outageAssetKind` says which were used: `production`,
  `generation`, `mixed` (both, in different hours) or none.
- Each outage subtracts its unavailable MW for the part of the hour it covers. Records of the same unit (the same
  asset, or the same document when no asset is published) do not add up: at each moment the largest one counts,
  capped at the unit's nominal power when published. A record without unavailable MW counts as zero (a note gives
  the number).
- The unavailable MW of a record is the worst case of its whole window: the adapter stores the lowest available
  capacity published for it, not its changes within the window, so a partly recovering unit is subtracted in full
  until the record ends.
- Per hour: margin = dispatchable − unavailable + wind/solar forecast − load forecast. Hours without a load forecast
  or with a gap in a stored wind or solar forecast are left out.
- Per CET month: hours, minimum margin and its hour, mean margin, the 5th percentile of the margin (nearest rank),
  hours with a negative margin and the mean of each component. An `all` row over the whole range follows when the
  range spans more than one month.

## Limits

This is an indicator, not an adequacy assessment:

- installed capacity is not available capacity (fuel, must-run, mothballed units, seasonal derating);
- imports, exports, storage, demand response and reserves are not modelled;
- only outages that are published on the Transparency Platform are subtracted; smaller units are not reported there;
- a negative margin does not mean a supply shortfall; the zone may import.
