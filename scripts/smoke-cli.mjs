// Smoke test of the built CLI, run by CI after `npm run build`. Cross-platform: no shell features.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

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

console.log('smoke: ok');
