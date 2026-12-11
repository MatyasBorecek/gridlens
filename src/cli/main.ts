import { readFileSync } from 'node:fs';
import { GridlensError } from '../core/errors.js';
import { SYNC_AREAS, isSyncArea, listZones, neighbours, type Zone } from '../core/zones.js';
import { createDefaultRegistry } from '../sources/default.js';
import {
  EXIT_OK,
  EXIT_RUNTIME,
  EXIT_USAGE,
  UsageError,
  json,
  parse,
  table,
  type CliDeps,
  type Command,
  type Io,
} from './shared.js';
import { ANALYSE_COMMAND } from './analyse-command.js';
import { STORE_COMMANDS, STORE_NOTE } from './store-commands.js';

export { EXIT_OK, EXIT_RUNTIME, EXIT_USAGE, UsageError, type CliDeps, type Io };

const ZONES_HELP = `  zones      List bidding zones
               --country <CC>     only zones covering this ISO country code
               --sync-area <SA>   only zones in this synchronous area (${SYNC_AREAS.join(', ')})
               --all              include zones that no longer exist
               --json             machine-readable output
`;

const SOURCES_HELP = `  sources    List the registered data sources
               --json             machine-readable output
`;

/** Every command, in help order. Adding a command means adding one entry here. */
const COMMANDS: readonly Command[] = [
  { name: 'zones', help: ZONES_HELP, run: (args, io) => zonesCommand(args, io) },
  { name: 'sources', help: SOURCES_HELP, run: sourcesCommand },
  ...STORE_COMMANDS,
  ANALYSE_COMMAND,
];

function help(): string {
  return `gridlens - public European power-grid data

Usage:
  gridlens <command> [options]

Commands:
${COMMANDS.map((c) => c.help).join('')}${STORE_NOTE}
Options:
  -h, --help       show this help
  -v, --version    print the version

Exit codes: 0 ok, 1 runtime error, 2 usage error.
`;
}

export function readVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
  if (typeof pkg.version !== 'string') throw new Error('package.json has no version.');
  return pkg.version;
}

function zonesCommand(args: string[], io: Io): number {
  const { values } = parse(args, {
    country: { type: 'string' },
    'sync-area': { type: 'string' },
    all: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  });
  if (values.help) {
    io.stdout(help());
    return EXIT_OK;
  }
  const country = values.country?.trim().toUpperCase();
  if (country !== undefined && !/^[A-Z]{2}$/.test(country)) {
    throw new UsageError(`--country expects a two-letter ISO code, got '${values.country}'.`);
  }
  const syncAreaArg = values['sync-area']?.trim().toUpperCase();
  if (syncAreaArg !== undefined && !isSyncArea(syncAreaArg)) {
    throw new UsageError(`--sync-area must be one of ${SYNC_AREAS.join(', ')}, got '${values['sync-area']}'.`);
  }
  const zones = listZones({
    ...(country !== undefined ? { country } : {}),
    ...(syncAreaArg !== undefined ? { syncArea: syncAreaArg } : {}),
    includeHistorical: values.all,
  });
  if (values.json) {
    io.stdout(json(zones.map((zone) => ({ ...zone, neighbours: neighbours(zone.code) }))));
    return EXIT_OK;
  }
  if (zones.length === 0) {
    io.stderr('No zones match the filters.\n');
    return EXIT_OK;
  }
  const header = ['CODE', 'EIC', 'COUNTRIES', 'SYNC', 'TIME ZONE', 'NAME'];
  if (values.all) header.splice(5, 0, 'VALID');
  io.stdout(table(header, zones.map((zone) => zoneRow(zone, values.all))));
  return EXIT_OK;
}

function zoneRow(zone: Zone, withValidity: boolean): string[] {
  const row = [zone.code, zone.eic, zone.countries.join(','), zone.syncArea, zone.timeZone, zone.name];
  if (withValidity) row.splice(5, 0, `${zone.validFrom ?? ''}..${zone.validTo ?? ''}`);
  return row;
}

function sourcesCommand(args: string[], io: Io, deps: CliDeps): number {
  const { values } = parse(args, {
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  });
  if (values.help) {
    io.stdout(help());
    return EXIT_OK;
  }
  const registry = deps.registry ?? createDefaultRegistry();
  const env = deps.env ?? {};
  // Only whether a key is set is reported, never its value.
  const sources = registry.descriptors().map((d) => ({
    id: d.id,
    name: d.name,
    homepage: d.homepage,
    licence: d.licence.id,
    redistributable: d.licence.redistributable,
    rateLimit: { ...d.rateLimit },
    ...(d.keyEnv !== undefined ? { keyEnv: d.keyEnv, keyConfigured: (env[d.keyEnv] ?? '').trim() !== '' } : {}),
  }));
  if (values.json) {
    io.stdout(json(sources));
    return EXIT_OK;
  }
  const rows = sources.map((s) => [
    s.id,
    s.keyEnv === undefined ? '-' : `${s.keyEnv} (${s.keyConfigured ? 'set' : 'not set'})`,
    `${s.licence}${s.redistributable ? '' : ' (restricted)'}`,
    s.name,
  ]);
  io.stdout(table(['ID', 'KEY', 'LICENCE', 'NAME'], rows));
  return EXIT_OK;
}

/** Runs the CLI and returns the exit code. Never calls `process.exit`. */
export async function run(argv: readonly string[], io: Io, deps: CliDeps = {}): Promise<number> {
  const [first, ...rest] = argv;
  try {
    if (first === undefined || first === '-h' || first === '--help' || first === 'help') {
      io.stdout(help());
      return EXIT_OK;
    }
    if (first === '-v' || first === '--version') {
      io.stdout(`${readVersion()}\n`);
      return EXIT_OK;
    }
    const command = COMMANDS.find((c) => c.name === first);
    if (command === undefined) throw new UsageError(`Unknown command '${first}'.`);
    return await command.run(rest, io, deps);
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr(`gridlens: ${err.message}\nRun 'gridlens --help' for usage.\n`);
      return EXIT_USAGE;
    }
    const message = err instanceof GridlensError ? `${err.name}: ${err.message}` : err instanceof Error ? err.message : String(err);
    io.stderr(`gridlens: ${message}\n`);
    return EXIT_RUNTIME;
  }
}
