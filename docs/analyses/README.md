# Analyses

`gridlens analyse <name>` runs one analysis over the local store; without a name it lists them. Every analysis is a
pure function in `src/analyses/` over stored series (and, for two of them, stored outages). The CLI loads the
series it needs, picks one source per series (ENTSO-E first; `--source` overrides) and prints tables or, with
`--json`, the full result.

Common rules:

- Timestamps are UTC period starts. Months and delivery days follow the CET delivery calendar (`Europe/Brussels`);
  plain dates on the command line are midnight in `--tz`, which defaults to `Europe/Brussels` for `analyse`.
- Values are time-weighted: a 15-minute period counts as a quarter of an hour, so series of different resolutions
  (PT60M before and PT15M after 1 Oct 2025) can be compared.
- A result carries the licences of every series and outage it used and `redistributable`, which is true only when
  all of them are. A result with restricted inputs (for example ENTSO-E day-ahead prices, see `docs/sources.md`) is
  for local use, not for publication.
- Missing data is reported, not guessed: an analysis without its required series fails with a message naming the
  series and the `gridlens fetch` command that stores it; optional inputs that are missing are listed in `notes`.

| Name | Write-up |
|---|---|
| `negative-prices` | [negative-prices.md](negative-prices.md) |
| `mtu-spread` | [mtu-spread.md](mtu-spread.md) |
| `neighbour-spreads` | [neighbour-spreads.md](neighbour-spreads.md) |
| `frequency` | [frequency.md](frequency.md) |
| `renewable-profile` | [renewable-profile.md](renewable-profile.md) |
| `border-capacity` | [border-capacity.md](border-capacity.md) |
| `power-margin` | [power-margin.md](power-margin.md) |
