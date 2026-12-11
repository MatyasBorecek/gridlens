// Smoke test of the built CLI, run by CI after `npm run build`. Cross-platform: no shell features.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cli = fileURLToPath(new URL('../dist/cli/index.js', import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });

const fail = (msg, r) => {
  console.error(`smoke: ${msg}`);
  if (r) console.error(r.stdout, r.stderr);
  process.exit(1);
};

const version = run('--version');
if (version.status !== 0 || !/^\d+\.\d+\.\d+/.test(version.stdout.trim())) fail('--version', version);

const zones = run('zones', '--json');
if (zones.status !== 0) fail('zones --json exit code', zones);
const list = JSON.parse(zones.stdout);
if (!Array.isArray(list) || !list.some((z) => z.code === 'CZ')) fail('zones --json has no CZ', zones);

const sources = run('sources', '--json');
if (sources.status !== 0 || !Array.isArray(JSON.parse(sources.stdout))) fail('sources --json', sources);

const bad = run('no-such-command');
if (bad.status !== 2) fail('unknown command must exit 2', bad);

// Store: create a DuckDB file through the built library, then read it with the built CLI (loads the native binding).
const dir = mkdtempSync(join(tmpdir(), 'gridlens-smoke-'));
try {
  const db = join(dir, 'smoke.duckdb');
  const { Store } = await import(pathToFileURL(fileURLToPath(new URL('../dist/index.js', import.meta.url))).href);
  (await Store.open(db)).close();
  const status = run('status', '--json', '--db', db);
  if (status.status !== 0 || JSON.stringify(JSON.parse(status.stdout)) !== '[]') fail('status --json on an empty store', status);
  const sql = run('sql', '--format', 'json', '--db', db, 'SELECT count(*) AS n FROM points');
  if (sql.status !== 0 || JSON.parse(sql.stdout)[0]?.n !== 0) fail('sql on an empty store', sql);
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('smoke: ok');
