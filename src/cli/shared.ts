import { parseArgs, type ParseArgsConfig } from 'node:util';
import type { Http, HttpClientOptions } from '../http/client.js';
import type { AdapterRegistry } from '../sources/registry.js';

/** Where the CLI writes. Injected so tests can capture output. */
export interface Io {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** Dependencies of the CLI. Injected so tests use a temporary store, a fake clock and no network. */
export interface CliDeps {
  /** Defaults to `createDefaultRegistry()`. */
  registry?: AdapterRegistry;
  env?: Readonly<Record<string, string | undefined>>;
  /** Store file; overrides `GRIDLENS_DB` and the default `data/gridlens.duckdb`. `--db` overrides this. */
  dbPath?: string;
  /** Replaces the HTTP client. Without it the CLI builds one throttled to the registry's rate limits. */
  http?: Http;
  /** Options of the HTTP client the CLI builds when `http` is not given (fake fetch, clock or sleep in tests). */
  httpOptions?: HttpClientOptions;
  /** Clock, epoch ms. */
  now?: () => number;
}

/** One CLI command: its name, its lines in the help text, and what it runs. */
export interface Command {
  readonly name: string;
  /** Help lines, indented by two spaces, ending with a newline. */
  readonly help: string;
  run(args: string[], io: Io, deps: CliDeps): number | Promise<number>;
}

export const EXIT_OK = 0;
export const EXIT_RUNTIME = 1;
export const EXIT_USAGE = 2;

/** Bad command-line input; exits with code 2. */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

type ParsedArgs<T extends ParseArgsConfig['options']> = ReturnType<
  typeof parseArgs<{ args: string[]; options: T; allowPositionals: boolean; strict: true }>
>;

/** Parses command arguments strictly; unknown or malformed flags throw `UsageError`. */
export function parse<T extends ParseArgsConfig['options']>(
  args: string[],
  options: T,
  positionals = false,
): ParsedArgs<T> {
  try {
    return parseArgs({ args, options, allowPositionals: positionals, strict: true });
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err));
  }
}

export const HELP_OPTION = { help: { type: 'boolean', short: 'h', default: false } } as const;

/** Pretty-printed JSON with a trailing newline. */
export function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** A plain-text table: columns padded to their widest cell, the last column unpadded. */
export function table(header: string[], rows: string[][]): string {
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? '').length)));
  const line = (cells: string[]) =>
    cells
      .map((c, i) => (i === cells.length - 1 ? c : c.padEnd(widths[i] ?? 0)))
      .join('  ')
      .trimEnd();
  return [line(header), ...rows.map(line)].map((l) => `${l}\n`).join('');
}
