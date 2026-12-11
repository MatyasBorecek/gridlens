# Border utilisation and congestion

`gridlens analyse border-capacity --area CZ [--area-to DE-LU] [--threshold 0.99]`

## Question

How often is the day-ahead offered capacity on a border used up by scheduled exchanges, what is the price spread in
those hours compared with the others, and were transmission outages published on the border at the time?

## Inputs

- Required per direction: `exchange.scheduled` and `capacity.offeredDayAhead` (ENTSO-E). A direction with only one of
  them is left out with a note.
- Optional: `price.dayAhead` of both zones (for spreads) and stored transmission outages of the border in either
  orientation (`gridlens fetch --source entsoe --outages transmission --area CZ --area-to DE-LU --from ...`).
- Both directions of every border of the zone with stored capacity or exchange data, or the one border given by
  `--area-to`.

## Method

Per direction and UTC hour with both series and a positive offered capacity:

- utilisation = scheduled exchange / offered capacity; the hour is congested when utilisation reaches the threshold
  (default 0.99, at most 1.5);
- mean capacity, exchange and utilisation, congested hours and share;
- mean price spread (to − from) in congested and in other hours;
- hours with at least one active, latest-revision transmission outage on the border, overall and among the congested
  hours. Outages are context only: they are not subtracted from anything.

## Limits

- Offered capacity is what ENTSO-E publishes for explicit and implicit allocation; on flow-based borders (Core,
  Nordic) the capacity that limits trade is a flow-based domain, which this analysis does not model. JAO data is not
  used (see design §9).
- Scheduled exchanges are commercial schedules, not physical flows.
- Hours with zero offered capacity are left out and counted in a note.
- No capacity calculation, grid model or security analysis: the analysis only compares published numbers.
