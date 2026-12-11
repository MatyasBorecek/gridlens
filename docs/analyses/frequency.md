# Frequency quality

`gridlens analyse frequency [--area CE,NORDIC,GB]`

## Question

How is the grid frequency distributed in the European synchronous areas, how much time does it spend outside
±50 mHz and ±100 mHz, and does it deviate more around the full hour?

## Inputs

- `frequency` per synchronous area (`CE`, `NORDIC`, `GB`; default all three). Sources: Energy-Charts (CE),
  Fingrid (Nordic), NESO (GB). An area without data is left out with a note.

## Method

Per synchronous area, time-weighted over the stored samples (so one-second, one-minute and hourly series can be
mixed):

- mean, standard deviation (mHz), minimum, maximum and the 1st, 5th, 50th, 95th and 99th percentiles;
- share of time with |f − 50 Hz| above each band (default 50 and 100 mHz);
- histogram of the deviation in 10 mHz bins;
- for sub-hourly data, a profile per minute of the UTC hour (mean and mean absolute deviation, each sample assigned
  to the minute it starts in) and the hour-boundary ratio: mean absolute deviation in minutes 58, 59, 00 and 01
  divided by that in the other minutes.

The nominal frequency is 50 Hz in all European synchronous areas. ENTSO-E has described systematic frequency
deviations around the full hour, linked to hourly schedule changes (sources in `docs/sources.md`); the minute
profile and the ratio make them visible without claiming a cause for a given dataset.

## Limits

- The bands are analysis parameters, not a compliance check against the grid code's frequency quality targets.
- Hourly or one-minute averages hide short excursions; results depend on the resolution the source publishes.
- With 15-minute schedules (since Oct 2025) deviations may also appear at the quarter hour; the minute profile shows
  them, the ratio does not.
