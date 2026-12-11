import { ANALYSES, getAnalysis, type AnalysisOptions } from '../analyses/registry.js';
import { isSourceId } from '../core/series.js';
import { DELIVERY_TIME_ZONE, addDays, isValidTimeZone, localDate, zonedMidnightUtc } from '../core/time.js';
import { resolveDate } from '../store/fetch.js';
import { closing, dbPath, missingStoreError, openReadOnly, STORE_NOTE } from './store-commands.js';
import { HELP_OPTION, UsageError, json, parse, table, type CliDeps, type Command, type Io } from './shared.js';

export const ANALYSE_HELP = `  analyse    Run an analysis over the store: gridlens analyse <name> (without a name: list them)
               --area <A[,B..]>   bidding zones (synchronous areas for frequency)
               --area-to <zone>   the other side of a border (border analyses)
               --from <date> --to <date>  only data in this range
               --tz <zone>        time zone of plain dates (default ${DELIVERY_TIME_ZONE})
               --source <id>      use series of this source only
               --threshold <x>    border-capacity: congestion share (default 0.99)
               --json             the full result as JSON
`;

function usage(): string {
  return `Usage:\n${ANALYSE_HELP}${STORE_NOTE}\nAnalyses:\n${listing()}`;
}

function listing(): string {
  return table(
    ['NAME', 'SUMMARY'],
    ANALYSES.map((a) => [a.name, a.summary]),
  );
}

async function analyseCommand(args: string[], io: Io, deps: CliDeps): Promise<number> {
  const { values, positionals } = parse(
    args,
    {
      area: { type: 'string' },
      'area-to': { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      tz: { type: 'string' },
      source: { type: 'string' },
      threshold: { type: 'string' },
      json: { type: 'boolean', default: false },
      list: { type: 'boolean', default: false },
      db: { type: 'string' },
      ...HELP_OPTION,
    },
    true,
  );
  if (values.help) {
    io.stdout(usage());
    return 0;
  }
  const name = positionals[0];
  if (name === undefined || values.list) {
    if (values.json) io.stdout(json(ANALYSES.map((a) => ({ name: a.name, title: a.title, summary: a.summary }))));
    else io.stdout(listing());
    return 0;
  }
  if (positionals.length > 1) throw new UsageError(`analyse takes one analysis name, got: ${positionals.join(' ')}.`);
  const def = getAnalysis(name);
  if (def === undefined) {
    throw new UsageError(`Unknown analysis '${name}'. Known: ${ANALYSES.map((a) => a.name).join(', ')}.`);
  }
  const options = analysisOptions((deps.now ?? Date.now)(), values);
  const path = dbPath(values.db, deps);
  const store = await openReadOnly(path, false);
  if (store === undefined) throw missingStoreError(path);
  const result = await closing(store, () => def.run(store, options));
  if (values.json) {
    io.stdout(json(result));
    return 0;
  }
  const out: string[] = [`${def.title}${result.range !== null ? `, ${result.range.start} .. ${result.range.end}` : ''}\n`];
  for (const t of def.tables(result)) {
    out.push('\n');
    if (t.title !== undefined) out.push(`${t.title}\n`);
    out.push(t.rows.length > 0 ? table(t.header, t.rows) : '(no rows)\n');
  }
  if (result.notes.length > 0) out.push(`\nNotes:\n${result.notes.map((n) => `  - ${n}\n`).join('')}`);
  const licences = [...new Set(result.licences.map((l) => l.id))].join(', ');
  out.push(
    `\nLicences: ${licences === '' ? '-' : licences}${result.redistributable ? '' : ' (restricted: not for publication)'}\n`,
  );
  io.stdout(out.join(''));
  return 0;
}

function splitList(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

function analysisOptions(
  now: number,
  values: {
  area?: string | undefined;
  'area-to'?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  tz?: string | undefined;
  source?: string | undefined;
  threshold?: string | undefined;
  },
): AnalysisOptions {
  const options: AnalysisOptions = {};
  if (values.area !== undefined) {
    const areas = splitList(values.area).map((a) => a.toUpperCase());
    if (areas.length === 0) throw new UsageError('--area is empty.');
    options.areas = areas;
  }
  if (values['area-to'] !== undefined) {
    const areaTo = values['area-to'].trim().toUpperCase();
    if (areaTo === '') throw new UsageError('--area-to is empty.');
    options.areaTo = areaTo;
  }
  const tz = values.tz ?? DELIVERY_TIME_ZONE;
  if (!isValidTimeZone(tz)) throw new UsageError(`--tz: unknown time zone '${tz}'.`);
  if (values.to !== undefined && values.from === undefined) throw new UsageError('--to needs --from.');
  if (values.from !== undefined) {
    const start = resolveDate(values.from, tz, '--from');
    // Like fetch: without --to, up to the end of today in the time zone.
    const end =
      values.to !== undefined ? resolveDate(values.to, tz, '--to') : zonedMidnightUtc(addDays(localDate(now, tz), 1), tz);
    if (end <= start) throw new UsageError('--to must be after --from.');
    options.range = { start, end };
  }
  if (values.source !== undefined) {
    if (!isSourceId(values.source)) throw new UsageError(`--source: malformed source id '${values.source}'.`);
    options.source = values.source;
  }
  if (values.threshold !== undefined) {
    const threshold = Number(values.threshold);
    if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1.5) {
      throw new UsageError(`--threshold expects a share above 0 and at most 1.5, got '${values.threshold}'.`);
    }
    options.threshold = threshold;
  }
  return options;
}

export const ANALYSE_COMMAND: Command = { name: 'analyse', help: ANALYSE_HELP, run: analyseCommand };
