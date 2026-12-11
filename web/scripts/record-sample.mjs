// Records the responses the dashboard sample is built from, through the real gridlens adapters.
//
//   npm run build            (in the repository root: the script imports ../../dist)
//   node web/scripts/record-sample.mjs
//
// Only keyless sources with an open licence are asked. Every query runs through its adapter first, and the recorded
// responses of a query are kept only when every series it yields is redistributable (the licence gate of design
// §4.4), so no restricted data ever lands in `web/sample/recordings/`. The recordings are trimmed to a few days and
// are the fixtures `build-sample.mjs` replays; see `web/sample/README.md`.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDefaultRegistry, createHttpClient, isRedistributable, NoDataError } from '../../dist/index.js';
import { SAMPLE_QUERIES } from './sample-queries.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(here, '../sample/recordings');

const registry = createDefaultRegistry();
/** url -> parsed JSON body, per source; responses of the query being run are staged first. */
const recorded = new Map();
let staged = new Map();

/** Every response seen, so a URL two queries share (generation and load, flows to each neighbour) is asked once. */
const seen = new Map();
/** Throttle per host, only for real network calls: the strictest published limit (Energy-Charts, 2 per minute). */
const lastCall = new Map();
const GAP_MS = 31_000;

const http = createHttpClient(registry, {
  rateLimits: Object.fromEntries(registry.list().map((a) => [a.id, { requests: 1000, intervalMs: 1000 }])),
  fetch: async (input, init) => {
    const url = String(input);
    let hit = seen.get(url);
    if (hit === undefined) {
      const host = new URL(url).host;
      const wait = (lastCall.get(host) ?? 0) + GAP_MS - Date.now();
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      lastCall.set(host, Date.now());
      const res = await globalThis.fetch(url, init);
      hit = { status: res.status, text: await res.text() };
      seen.set(url, hit);
    }
    if (hit.status === 200) staged.set(url, JSON.parse(hit.text));
    return new Response(hit.text, { status: hit.status, headers: { 'content-type': 'application/json' } });
  },
});

for (const q of SAMPLE_QUERIES) {
  const adapter = registry.get(q.source);
  const label = [q.source, q.metric, q.area, q.areaTo].filter(Boolean).join(' ');
  staged = new Map();
  try {
    const series = await adapter.fetch(
      { metric: q.metric, area: q.area, areaTo: q.areaTo, start: Date.parse(q.start), end: Date.parse(q.end) },
      { http, env: {} },
    );
    if (!isRedistributable(series.map((s) => s.licence))) {
      console.log(`skip   ${label}: not redistributable (${[...new Set(series.map((s) => s.licence.id))].join(', ')})`);
      continue;
    }
    let bySource = recorded.get(q.source);
    if (bySource === undefined) recorded.set(q.source, (bySource = new Map()));
    for (const [url, body] of staged) bySource.set(url, body);
    console.log(`ok     ${label}: ${series.length} series, ${series.reduce((n, s) => n + s.points.length, 0)} points`);
  } catch (err) {
    console.log(`${err instanceof NoDataError ? 'nodata' : 'error '} ${label}: ${err.message}`);
  }
}

await mkdir(outDir, { recursive: true });
for (const [source, bodies] of recorded) {
  const file = resolve(outDir, `${source}.json`);
  const responses = [...bodies].map(([url, body]) => ({ url, body }));
  await writeFile(file, JSON.stringify({ source, recordedAt: new Date().toISOString(), responses }) + '\n');
  console.log(`wrote ${file} (${responses.length} responses)`);
}
