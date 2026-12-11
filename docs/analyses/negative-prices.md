# Negative prices

`gridlens analyse negative-prices --area CZ,DE-LU [--from ..] [--to ..]`

## Question

How often is the day-ahead price below zero in a zone, and how large is the wind and solar share of load in those
periods compared with all periods?

## Inputs

- Required: `price.dayAhead` per zone.
- Optional: `generation.actual` for production types B16 (solar), B18 (wind offshore) and B19 (wind onshore), and
  `load.actual`. Without them the share columns stay empty and a note says why. A missing production type counts as
  zero generation (many zones have no offshore wind).

## Method

Per zone and CET month, time-weighted over the price periods:

- priced hours, hours with a price below zero, their share, hours with a price of exactly zero;
- minimum price and the time-weighted mean of the negative prices;
- wind and solar share of load per price period: (B16 + B18 + B19) / load, each averaged over the period; a period
  where a generation or load series does not cover the whole period gets no share. The table shows the mean share
  over all priced periods and over the negative-price periods.

## Limits

- Day-ahead prices only; intraday and balancing prices are not covered.
- The share uses actual generation and load, not the forecasts the market cleared on.
- The share is a share of load, so it can exceed 100 % in export hours.
- A zone that changed (DE-AT-LU before 1 Oct 2018) is analysed under the zone code the series is stored under.
