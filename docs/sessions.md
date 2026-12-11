# Sessions

gridlens is built in seven sessions, one after another. Each session reads `CLAUDE.md`, `docs/design.md`,
`docs/sources.md` and its own section below, implements the section and ends with the closing ritual.

## Rules for every session

1. Work directly on `main` in this checkout. Do not create branches or worktrees.
2. Follow the hard rules in `CLAUDE.md` (clean-room, read-only analytics, cite sources, no secrets, no AI
   attribution).
3. `docs/design.md` is the specification. If the code has to differ, update the design in the same commit.
4. A fact tagged *unverified* in `docs/sources.md` must be verified from a public source before code depends on it.
   Add the link. If it cannot be verified, leave the feature out and write that down.
5. No network and no API key in tests. Missing keys never block a session.
6. Sub-agents must not run on a Fable model. Give every sub-agent an explicit model (Opus or Sonnet).
7. Do not start the next session's work.

## Closing ritual (last steps of every session)

1. **Review.** Start a new sub-agent (explicit non-Fable model) that has not seen the implementation discussion and
   ask it for a technical code review of the session's diff: correctness, edge cases (DST, resolution change, empty
   responses), error handling, secrets in logs, Windows compatibility, agreement with `docs/design.md`. Fix every
   confirmed finding. Write down the rejected ones with a reason in the final report.
2. **Tests.** Cover every happy path of what the session built and a selection of alternative flows (invalid input,
   empty result, HTTP errors and rate limits, DST days, resolution change). `npm run typecheck`, `npm run build` and
   `npm test` must pass.
3. **Commit and push.** One or a few commits with English messages prefixed by the session (`S1: ...`), no AI
   attribution, then `git push origin main`. Check `git status` first: no `.env`, no `data/`, no raw dumps.
4. **Report.** What was built, what was left out and why, review findings and their outcome, test count, the commit
   hash.

## S1. Foundation

Design §2–§5, §8 (shell only).

- `package.json`, tsconfigs, vitest, `.env.example`, GitHub Actions workflow.
- `src/core`: time and delivery day, resolution, series and helpers, metrics, licence, errors, zone registry with
  verified zones only (current European bidding zones with EIC codes; history entries only where a source was found).
- `src/http`: `HttpClient` with rate limit, retry, timeout, secret masking, `chunkPeriod`.
- `src/sources`: adapter interface and a registry of adapters (empty for now).
- `src/cli`: `gridlens --help`, `--version`, `zones`, `sources`.
- Done when: CI workflow is in place, `gridlens zones --json` prints the registry, tests cover DST days (23 / 25
  hours, 92 / 100 quarter-hours), series validation and merging, EIC check characters, retry and rate-limit behaviour
  with a fake clock.

## S2. ENTSO-E adapter

Design §6.

- Request builder for the eight metrics, period chunking, offset paging.
- XML parser: TimeSeries / Period / Point, curve types A01 and A03, mixed resolutions, acknowledgement documents on
  HTTP 200, ZIP detection.
- Fixtures (synthetic, marked) and `scripts/record-fixtures.mjs`.
- Done when: every metric has a parsed fixture, tests cover the autumn and spring DST days, the 1 Oct 2025 resolution
  change, "no matching data", 429 with back-off, a missing token (`ConfigError`) and a token never appearing in an
  error message.

## S3. Store and CLI

Design §7, §8.

- DuckDB store, upsert, coverage view, Parquet / CSV / JSON export.
- `fetch` (single query and config file, incremental), `status`, `sql`, `export` with the `--public` licence gate.
- Done when: an end-to-end test runs `fetch` against a fake adapter into a temporary store and queries it with `sql`;
  re-running `fetch` downloads nothing; `export --public` leaves out non-redistributable series; CI is green on
  Windows with the DuckDB binding.

## S4. National adapters

Design §9.

- Energy-Charts, Energinet, NESO, ODRÉ, Fingrid, each with a verified licence entry in `docs/sources.md`.
- Frequency for CE, GB and the Nordic area.
- Fixtures recorded from the live keyless APIs, trimmed to a small size; Fingrid synthetic.
- Done when: every adapter maps at least its listed metrics, licences are set per series (restricted Energy-Charts
  prices included), and the same query for one zone from two sources yields comparable series in a test.

## S5. Analyses

Design §10.

- Five analysis modules, `gridlens analyse <name>`, write-ups in `docs/analyses/`.
- Done when: each analysis has tests on fixtures with hand-checked expected values and a write-up that states the
  method and the limits of the data.

## S6. Dashboard

Design §11.

- Vite app in `web/`, data from `gridlens export --public`, attribution footer, sample data built from
  redistributable fixtures.
- Done when: `npm run build` in `web/` produces a static site that opens without a server-side component, the
  licence gate is tested, and the views were checked in a browser.

## S7. Docs and quality

- README (what it is, quick start, examples, data sources and licences), `docs/design.md` brought in line with the
  code, CHANGELOG, version 0.1.0.
- `scripts/prepublish-check.mjs`: scans the tree and the git history for keys, forbidden names and missing source
  links; wired into `npm run check`.
- Coverage report and a pass over thin spots.
- Done when: a fresh clone builds, tests and runs the README examples on Windows, and the pre-publication check
  passes.
