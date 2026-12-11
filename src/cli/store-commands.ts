import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { ConfigError, GridlensError } from '../core/errors.js';
import { toIso } from '../core/time.js';
import { HttpClient } from '../http/client.js';
import { createDefaultRegistry, type AdapterRegistry } from '../sources/registry.js';
import { EXPORT_FORMATS, exportStore, isExportFormat } from '../store/export.js';
import { parseFetchConfig, resolveFetchSpec, runFetchJob, type FetchJob } from '../store/fetch.js';
import { Store, missingStoreError, type QueryResult } from '../store/store.js';

/** Store-related dependencies of the CLI (S3). Injected so tests use a temporary store, a fake clock and no network. */
export interface StoreCliDeps {
  registry?: AdapterRegistry;
  env?: Readonly<Record<string, string | undefined>>;
  /** Store file; overrides `GRIDLENS_DB` and the default `data/gridlens.duckdb`. `--db` overrides this. */
  dbPath?: string;
  http?: HttpClient;
  /** Clock, epoch ms. */
  now?: () => number;
}

interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** Bad command-line input. The CLI maps it to its own usage error (exit 2). */
export class StoreUsageError extends Error {
  override readonly name = 'StoreUsageError';
}

export const DEFAULT_DB_PATH = 'data/gridlens.duckdb';

export const STORE_HELP = `  fetch      Download series into the local store; only missing ranges are requested
               --source <id> --metric <id> --area <A[,B..]> --from <date> [--to <date>]
               --area-to <zone>   target zone of flows and exchanges
               --psr-type <Bxx>   ENTSO-E production type
               --tz <zone>        time zone of plain dates (default UTC)
               --config <file>    read the jobs from a JSON config instead
               --refetch          download the whole range again
               --json             machine-readable summary
  status     Show what the store holds (one line per series)
               --json             machine-readable output
  sql        Run a read-only SQL query against the store: gridlens sql "<query>"
               --format <f>       table (default), csv or json
  export     Export the store: --format parquet|csv|json --out <dir>
               --public           only redistributable series (refuses when there are none)
               --json             machine-readable summary
  Store commands take --db <file> (default: $GRIDLENS_DB or ${DEFAULT_DB_PATH}).
`;

const STORE_COMMANDS = new Set(['fetch', 'status', 'sql', 'export']);

export function isStoreCommand(command: string): boolean {
  return STORE_COMMANDS.has(command);
}

export async function runStoreCommand(command: string, args: string[], io: Io, deps: StoreCliDeps): Promise<number> {
  switch (command) {
    case 'fetch':
      return fetchCommand(args, io, deps);
    case 'status':
      return statusCommand(args, io, deps);
    case 'sql':
      return sqlCommand(args, io, deps);
    case 'export':
      return exportCommand(args, io, deps);
    default:
      throw new StoreUsageError(`Unknown command '${command}'.`);
  }
}

function parse<T extends ParseArgsConfig['options']>(args: string[], options: T, positionals = false) {
  try {
    return parseArgs({ args, options, allowPositionals: positionals, strict: true });
  } catch (err) {
    throw new StoreUsageError(err instanceof Error ? err.message : String(err));
  }
}

function dbPath(flag: string | undefined, deps: StoreCliDeps): string {
  const env = deps.env ?? {};
  const fromEnv = env.GRIDLENS_DB?.trim();
  return resolve(flag ?? deps.dbPath ?? (fromEnv !== undefined && fromEnv !== '' ? fromEnv : DEFAULT_DB_PATH));
}

async function openReadOnly(path: string, externalAccess = true): Promise<Store | undefined> {
  if (!existsSync(path)) return undefined;
  return Store.open(path, { readOnly: true, externalAccess });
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

const HELP_OPTION = { help: { type: 'boolean', short: 'h', default: false } } as const;

async function fetchCommand(args: string[], io: Io, deps: StoreCliDeps): Promise<number> {
  const { values } = parse(args, {
    source: { type: 'string' },
    metric: { type: 'string' },
    area: { type: 'string' },
    'area-to': { type: 'string' },
    'psr-type': { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    tz: { type: 'string' },
    config: { type: 'string' },
    refetch: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    db: { type: 'string' },
    ...HELP_OPTION,
  });
  if (values.help) {
    io.stdout(`Usage:\n${STORE_HELP}`);
    return 0;
  }
  const now = (deps.now ?? Date.now)();
  const single = ['source', 'metric', 'area', 'area-to', 'psr-type', 'from', 'to'] as const;
  let jobs: FetchJob[];
  try {
    if (values.config !== undefined) {
      const given = single.filter((k) => values[k] !== undefined);
      if (given.length > 0) {
        throw new StoreUsageError(`--config cannot be combined with ${given.map((k) => `--${k}`).join(', ')}.`);
      }
      let text: string;
      try {
        text = readFileSync(values.config, 'utf8');
      } catch (err) {
        throw new ConfigError(`Cannot read the config ${values.config}: ${err instanceof Error ? err.message : String(err)}`);
      }
      jobs = parseFetchConfig(text, { now, ...(values.tz !== undefined ? { timeZone: values.tz } : {}) });
    } else {
      for (const k of ['source', 'metric', 'area', 'from'] as const) {
        if (values[k] === undefined) throw new StoreUsageError(`fetch needs --${k} (or --config <file>).`);
      }
      const areas = (values.area as string).split(',').map((a) => a.trim()).filter((a) => a !== '');
      jobs = resolveFetchSpec(
        {
          source: values.source as string,
          metric: values.metric as string,
          areas,
          ...(values['area-to'] !== undefined ? { areaTo: values['area-to'] } : {}),
          ...(values['psr-type'] !== undefined ? { psrType: values['psr-type'] } : {}),
          from: values.from as string,
          ...(values.to !== undefined ? { to: values.to } : {}),
        },
        { now, ...(values.tz !== undefined ? { timeZone: values.tz } : {}) },
      );
    }
  } catch (err) {
    // A wrong flag value is a usage error; a broken config file is a runtime error.
    if (err instanceof ConfigError && values.config === undefined) throw new StoreUsageError(err.message);
    throw err;
  }

  const registry = deps.registry ?? createDefaultRegistry();
  const missing = [...new Set(jobs.map((j) => j.source))].filter((s) => !registry.has(s));
  if (missing.length > 0) {
    throw new ConfigError(`No adapter for source ${missing.map((s) => `'${s}'`).join(', ')} in this build.`);
  }

  const path = dbPath(values.db, deps);
  const store = await Store.open(path, { now: deps.now ?? Date.now });
  const ctx = { http: deps.http ?? new HttpClient(), env: deps.env ?? {} };
  const results: Record<string, unknown>[] = [];
  let failed = 0;
  try {
    for (const job of jobs) {
      const label = jobLabel(job);
      try {
        const adapter = registry.get(job.source);
        if (adapter === undefined) throw new ConfigError(`No adapter for source '${job.source}'.`);
        const r = await runFetchJob(store, adapter, job, { refetch: values.refetch, ctx });
        results.push({
          job: label,
          requests: r.requested.length,
          empty: r.empty,
          inserted: r.inserted,
          updated: r.updated,
        });
        if (!values.json) {
          io.stdout(
            r.requested.length === 0
              ? `${label}: up to date\n`
              : `${label}: ${r.requested.length} request(s), ${r.inserted} new, ${r.updated} updated point(s)` +
                  `${r.empty > 0 ? `, ${r.empty} without data` : ''}\n`,
          );
        }
      } catch (err) {
        failed++;
        const message = err instanceof GridlensError ? `${err.name}: ${err.message}` : err instanceof Error ? err.message : String(err);
        results.push({ job: label, error: message });
        io.stderr(`gridlens: ${label}: ${message}\n`);
      }
    }
  } finally {
    store.close();
  }
  if (values.json) io.stdout(json({ db: path, jobs: results }));
  return failed > 0 ? 1 : 0;
}

function jobLabel(job: FetchJob): string {
  const area = job.areaTo !== undefined ? `${job.area}>${job.areaTo}` : job.area;
  const psr = job.psrType !== undefined ? ` ${job.psrType}` : '';
  return `${job.source} ${job.metric} ${area}${psr} ${toIso(job.start)}..${toIso(job.end)}`;
}

async function statusCommand(args: string[], io: Io, deps: StoreCliDeps): Promise<number> {
  const { values } = parse(args, { json: { type: 'boolean', default: false }, db: { type: 'string' }, ...HELP_OPTION });
  if (values.help) {
    io.stdout(`Usage:\n${STORE_HELP}`);
    return 0;
  }
  const path = dbPath(values.db, deps);
  const store = await openReadOnly(path);
  const rows = store === undefined ? [] : await closing(store, () => store.coverage());
  if (values.json) {
    io.stdout(
      json(
        rows.map((r) => ({
          source: r.source,
          metric: r.metric,
          area: r.area,
          ...(r.areaTo !== undefined ? { areaTo: r.areaTo } : {}),
          ...(r.psrType !== undefined ? { psrType: r.psrType } : {}),
          resolution: r.resolution,
          unit: r.unit,
          first: toIso(r.first),
          last: toIso(r.last),
          points: r.points,
          nulls: r.nulls,
          licence: r.licence,
          lastFetchedAt: toIso(r.lastFetchedAt),
        })),
      ),
    );
    return 0;
  }
  if (rows.length === 0) {
    io.stdout(`Store is empty (${path}).\n`);
    return 0;
  }
  io.stdout(
    table(
      ['SOURCE', 'METRIC', 'AREA', 'PSR', 'RES', 'FIRST', 'LAST', 'POINTS', 'NULLS', 'LICENCE'],
      rows.map((r) => [
        r.source,
        r.metric,
        r.areaTo !== undefined ? `${r.area}>${r.areaTo}` : r.area,
        r.psrType ?? '-',
        r.resolution,
        toIso(r.first),
        toIso(r.last),
        String(r.points),
        String(r.nulls),
        `${r.licence.id}${r.licence.redistributable ? '' : ' (restricted)'}`,
      ]),
    ),
  );
  return 0;
}

async function sqlCommand(args: string[], io: Io, deps: StoreCliDeps): Promise<number> {
  const { values, positionals } = parse(
    args,
    { format: { type: 'string', default: 'table' }, db: { type: 'string' }, ...HELP_OPTION },
    true,
  );
  if (values.help) {
    io.stdout(`Usage:\n${STORE_HELP}`);
    return 0;
  }
  const format = values.format;
  if (format !== 'table' && format !== 'csv' && format !== 'json') {
    throw new StoreUsageError(`--format must be table, csv or json, got '${format}'.`);
  }
  if (positionals.length !== 1 || (positionals[0] ?? '').trim() === '') {
    throw new StoreUsageError('sql needs exactly one query argument: gridlens sql "SELECT ...".');
  }
  const path = dbPath(values.db, deps);
  // No external access: a query must not write files, read others, or export past the licence gate.
  const store = await openReadOnly(path, false);
  if (store === undefined) throw missingStoreError(path);
  const result = await closing(store, () => store.query(positionals[0] as string));
  io.stdout(renderQuery(result, format));
  return 0;
}

function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

function csvCell(value: unknown): string {
  const text = cell(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function renderQuery(result: QueryResult, format: 'table' | 'csv' | 'json'): string {
  if (format === 'json') return json(result.rows);
  const rows = result.rows.map((row) => result.columns.map((c) => row[c]));
  if (format === 'csv') {
    return [result.columns.map(csvCell), ...rows.map((r) => r.map(csvCell))].map((l) => `${l.join(',')}\n`).join('');
  }
  return table(
    result.columns,
    rows.map((r) => r.map((v) => (v === null || v === undefined ? 'NULL' : cell(v)))),
  );
}

async function exportCommand(args: string[], io: Io, deps: StoreCliDeps): Promise<number> {
  const { values } = parse(args, {
    format: { type: 'string' },
    out: { type: 'string' },
    public: { type: 'boolean', default: false },
    json: { type: 'boolean', default: false },
    db: { type: 'string' },
    ...HELP_OPTION,
  });
  if (values.help) {
    io.stdout(`Usage:\n${STORE_HELP}`);
    return 0;
  }
  if (!isExportFormat(values.format)) {
    throw new StoreUsageError(`export needs --format ${EXPORT_FORMATS.join('|')}.`);
  }
  if (values.out === undefined || values.out.trim() === '') throw new StoreUsageError('export needs --out <dir>.');
  const path = dbPath(values.db, deps);
  const store = await openReadOnly(path);
  if (store === undefined) throw missingStoreError(path);
  const format = values.format;
  const out = values.out;
  const result = await closing(store, () =>
    exportStore(store, { format, outDir: out, public: values.public, ...(deps.now ? { now: deps.now } : {}) }),
  );
  for (const e of result.excluded) io.stderr(`gridlens: left out ${e.key} (licence ${e.licence} is not redistributable)\n`);
  if (values.json) {
    io.stdout(
      json({ outDir: result.outDir, files: result.files, series: result.manifest.series.length, excluded: result.excluded }),
    );
  } else {
    io.stdout(
      `Exported ${result.manifest.series.length} series to ${result.outDir} (${result.files.length} file(s))` +
        `${result.excluded.length > 0 ? `, left out ${result.excluded.length} restricted series` : ''}.\n`,
    );
  }
  return 0;
}

async function closing<T>(store: Store, task: () => Promise<T>): Promise<T> {
  try {
    return await task();
  } finally {
    store.close();
  }
}
