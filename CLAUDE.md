# gridlens

Personal project: TypeScript client, CLI and dashboard for public European power-grid data. Pan-European scope: the
ENTSO-E Transparency Platform is the backbone, national open-data portals (Energy-Charts, Energinet, NESO, ODRÉ,
Fingrid) are optional adapters. Private repo for now.

- Roadmap: `PLAN.md`
- Specification: `docs/design.md`
- Sources of every domain fact: `docs/sources.md`
- Session briefs and the closing ritual: `docs/sessions.md`

## Hard rules

- **Clean-room.** Only public sources. Do not use code, names, data models, docs or examples from Unicorn, uuApp,
  Mimosa, Fingrid MMS or any client project, not even "for inspiration".
- **Read-only analytics.** No bidding, activation, optimisation or settlement logic. The project reads and analyses
  published market and system data only.
- **Cite sources.** Every piece of domain knowledge (market rules, codes, resolutions) gets a link to a public source
  in `docs/sources.md`. Facts tagged *unverified* there are verified before code depends on them.
- **Data licences.** Every series carries its licence and a `redistributable` flag. Public exports and the dashboard
  use redistributable series only.
- **Grid-coordination data** (capacities, outages, redispatching): terms and data model come only from the public
  documentation of ENTSO-E and JAO. No grid model, no security analysis, no capacity calculation.
- **Secrets.** API keys live only in `.env`, which is gitignored. Never commit keys, tokens or downloaded raw dumps.
- Use English for code, README and commits.
- No AI attribution in commits, PRs or docs.

## Tech

- Node.js >= 20, ESM, TypeScript, few runtime deps.
- Tests: vitest with recorded fixtures of public API responses, no network. Cover DST transitions and resolution
  changes (PT60M -> PT15M).
- Timestamps are UTC internally. Convert to local time only for display and for the CET delivery day.
- Windows must work.

## Working mode

- One session per phase (S1–S7). S2–S4 run in parallel, then S5 and S6, each in its own worktree, rebased onto
  `main` before the push.
- Every implementation session ends with: technical review by a fresh sub-agent, findings fixed, tests for all happy
  paths and selected alternative flows, then commit and push.
- Sub-agents never run on a Fable model; give them an explicit Opus or Sonnet model.
