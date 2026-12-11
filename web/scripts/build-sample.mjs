// Builds the dashboard sample export from the recorded responses in `web/sample/recordings/`, without network.
//
//   npm run build            (in the repository root: the script imports ../../dist)
//   npm run sample           (in web/)
//
// Every query of `sample-queries.mjs` runs through its real adapter, with `fetch` replaced by a lookup in the
// recordings (an unrecorded URL is a 404). The series go into an in-memory store and out through
// `gridlens export --public`'s code path, so the sample has exactly the format a real public export has and only
// redistributable series.
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigError, createDefaultRegistry, createHttpClient, exportStore, NoDataError, Store } from '../../dist/index.js';
import { SAMPLE_QUERIES } from './sample-queries.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const recordingsDir = resolve(here, '../sample/recordings');
const outDir = resolve(here, '../sample/export');

const responses = new Map();
for (const name of readdirSync(recordingsDir).filter((n) => n.endsWith('.json'))) {
  const file = JSON.parse(readFileSync(resolve(recordingsDir, name), 'utf8'));
  for (const { url, body } of file.responses) responses.set(url, JSON.stringify(body));
}

const registry = createDefaultRegistry();
const http = createHttpClient(registry, {
  rateLimits: Object.fromEntries(registry.list().map((a) => [a.id, { requests: 1_000_000, intervalMs: 1 }])),
  retry: { maxAttempts: 1 },
  fetch: async (input) => {
    const body = responses.get(String(input));
    return body === undefined
      ? new Response('{"error":"not recorded"}', { status: 404, headers: { 'content-type': 'application/json' } })
      : new Response(body, { status: 200, headers: { 'content-type': 'application/json' } });
  },
});

const store = await Store.open(':memory:');
try {
  let stored = 0;
  for (const q of SAMPLE_QUERIES) {
    const label = [q.source, q.metric, q.area, q.areaTo].filter(Boolean).join(' ');
    try {
      const series = await registry
        .get(q.source)
        .fetch({ metric: q.metric, area: q.area, areaTo: q.areaTo, start: Date.parse(q.start), end: Date.parse(q.end) }, { http, env: {} });
      await store.upsert(series);
      stored += series.length;
    } catch (err) {
      if (err instanceof NoDataError || err instanceof ConfigError) continue;
      // An unrecorded query (the recorder gave up on it) is a 404 here; leave it out of the sample.
      console.log(`skip ${label}: ${err.message.split('\n')[0].slice(0, 120)}`);
    }
  }
  const result = await exportStore(store, { format: 'json', public: true, outDir, now: () => Date.parse('2025-10-30T12:00:00Z') });
  console.log(`stored ${stored} series, exported ${result.manifest.series.length} to ${outDir}`);
  if (result.excluded?.length) console.log(`left out (not redistributable): ${result.excluded.length}`);
} finally {
  store.close();
}
