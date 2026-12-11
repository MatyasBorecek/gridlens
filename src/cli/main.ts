import { readFileSync } from 'node:fs';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { GridlensError } from '../core/errors.js';
import { SYNC_AREAS, isSyncArea, listZones, neighbours, type Zone } from '../core/zones.js';
import { SOURCE_CATALOG } from '../sources/catalog.js';
import { createDefaultRegistry, type AdapterRegistry } from '../sources/registry.js';
import { STORE_HELP, StoreUsageError, isStoreCommand, runStoreCommand, type StoreCliDeps } from './store-commands.js';

/** Where the CLI writes. Injected so tests can capture output. */
export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

export interface CliDeps extends StoreCliDeps {
  registry?: AdapterRegistry;
  env?: Readonly<Record<string, string | undefined>>;
}

export const EXIT_OK = 0;
export const EXIT_RUNTIME = 1;
export const EXIT_USAGE = 2;

/** Thrown for bad command-line input; exits with code 2. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

const HELP = `gridlens - public European power-grid data

Usage:
  gridlens <command> [options]

Commands:
  zones      List bidding zones
               --country <CC>     only zones covering this ISO country code
               --sync-area <SA>   only zones in this synchronous area (${SYNC_AREAS.join(', ')})
               --all              include zones that no longer exist
               --json             machine-readable output
  sources    List data sources
               --json             machine-readable output
${STORE_HELP}
Options:
  -h, --help       show this help
  -v, --version    print the version

Exit codes: 0 ok, 1 runtime error, 2 usage error.
`;

export function readVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
  if (typeof pkg.version !== 'string') throw new Error('package.json has no version.');
  return pkg.version;
}

function parse<T extends ParseArgsConfig['options']>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, allowPositionals: false, strict: true });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function table(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i] ?? 0)))
      .join('  ')
      .trimEnd();
  return [line(header), ...rows.map(line)].map((l) => `${l}\n`).join('');
}

function zonesCommand(args: string[], io: CliIo): number {
  const { values } = parse(args, {
    country: { type: 'string' },
    'sync-area': { type: 'string' },
    all: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  });
  if (values.help) {
    io.stdout(HELP);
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

function sourcesCommand(args: string[], io: CliIo, deps: CliDeps): number {
  const { values } = parse(args, {
    json: { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h', default: false },
  });
  if (values.help) {
    io.stdout(HELP);
    return EXIT_OK;
  }
  const registry = deps.registry ?? createDefaultRegistry();
  const env = deps.env ?? {};
  // Only whether a key is set is reported, never its value.
  const sources = SOURCE_CATALOG.map((s) => ({
    ...s,
    implemented: registry.has(s.id),
    ...(s.keyEnv !== undefined ? { keyConfigured: (env[s.keyEnv] ?? '').trim() !== '' } : {}),
  }));
  if (values.json) {
    io.stdout(json(sources));
    return EXIT_OK;
  }
  const rows = sources.map((s) => [
    s.id,
    s.implemented ? 'yes' : 'no',
    s.keyEnv === undefined ? '-' : `${s.keyEnv} (${s.keyConfigured ? 'set' : 'not set'})`,
    s.name,
  ]);
  io.stdout(table(['ID', 'IMPLEMENTED', 'KEY', 'NAME'], rows));
  return EXIT_OK;
}

/** Runs the CLI and returns the exit code. Never calls `process.exit`. */
export async function run(argv: readonly string[], io: CliIo, deps: CliDeps = {}): Promise<number> {
  const [first, ...rest] = argv;
  try {
    if (first === undefined || first === '-h' || first === '--help' || first === 'help') {
      io.stdout(HELP);
      return EXIT_OK;
    }
    if (first === '-v' || first === '--version') {
      io.stdout(`${readVersion()}\n`);
      return EXIT_OK;
    }
    switch (first) {
      case 'zones':
        return zonesCommand(rest, io);
      case 'sources':
        return sourcesCommand(rest, io, deps);
      default:
        if (isStoreCommand(first)) return await runStoreCommand(first, rest, io, deps);
        throw new UsageError(`Unknown command '${first}'.`);
    }
  } catch (err) {
    if (err instanceof UsageError || err instanceof StoreUsageError) {
      io.stderr(`gridlens: ${err.message}\nRun 'gridlens --help' for usage.\n`);
      return EXIT_USAGE;
    }
    const message = err instanceof GridlensError ? `${err.name}: ${err.message}` : err instanceof Error ? err.message : String(err);
    io.stderr(`gridlens: ${message}\n`);
    return EXIT_RUNTIME;
  }
}
