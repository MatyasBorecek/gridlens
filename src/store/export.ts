import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ConfigError, LicenceError } from '../core/errors.js';
import { assertRedistributable, type Licence } from '../core/licence.js';
import { toIso } from '../core/time.js';
import { KEY_COLUMNS } from './schema.js';
import { isoSql, type CoverageRow, type Store } from './store.js';

export const EXPORT_FORMATS = ['parquet', 'csv', 'json'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export function isExportFormat(value: unknown): value is ExportFormat {
  return typeof value === 'string' && (EXPORT_FORMATS as readonly string[]).includes(value);
}

/** Identifies the JSON export (design §7); `version` changes on any incompatible change. */
export const EXPORT_FORMAT_ID = 'gridlens-export';
export const EXPORT_FORMAT_VERSION = 1;

export const MANIFEST_FILE = 'manifest.json';
export const SERIES_DIR = 'series';
const DATA_FILES: Record<'parquet' | 'csv', string> = { parquet: 'points.parquet', csv: 'points.csv' };

export interface ExportOptions {
  format: ExportFormat;
  /** Created when missing. Earlier gridlens outputs in it (manifest, data files, `series/`) are replaced. */
  outDir: string;
  /**
   * Publishable export: only series whose every point is redistributable. Throws `LicenceError` when the store
   * holds data but none of it may be published.
   */
  public?: boolean;
  now?: () => number;
}

/** Licence entry of the manifest: one per distinct licence, with the sources that use it. */
export interface ManifestLicence extends Licence {
  sources: string[];
}

/** One series in the manifest. Times are ISO 8601 UTC period starts. */
export interface ManifestSeries {
  /** Path of the series file relative to the export directory (JSON format only). */
  file?: string;
  key: string;
  source: string;
  metric: string;
  area: string;
  areaTo?: string;
  psrType?: string;
  resolution: string;
  unit: string;
  licence: Licence;
  first: string;
  last: string;
  /** Number of stored points, `null` values included. */
  count: number;
  nulls: number;
}

export interface Manifest {
  format: typeof EXPORT_FORMAT_ID;
  version: typeof EXPORT_FORMAT_VERSION;
  generatedAt: string;
  public: boolean;
  dataFormat: ExportFormat;
  /** The single data file for Parquet and CSV; absent for JSON, where every series has its own `file`. */
  data?: string;
  licences: ManifestLicence[];
  series: ManifestSeries[];
}

/** A series file of the JSON export: the manifest entry (without `file`) plus the points. */
export interface SeriesFile extends Omit<ManifestSeries, 'file'> {
  /** `[period start as ISO 8601 UTC, value or null]`, sorted by time. */
  points: [string, number | null][];
}

export interface ExportResult {
  outDir: string;
  manifest: Manifest;
  /** Series left out by `public` because they are not redistributable. */
  excluded: { key: string; licence: string }[];
  files: string[];
}

/**
 * Exports the store (design §7). Always writes `manifest.json`; Parquet and CSV put every point into one file
 * (`points.parquet`, `points.csv`), JSON writes one file per series under `series/`.
 */
export async function exportStore(store: Store, options: ExportOptions): Promise<ExportResult> {
  const isPublic = options.public ?? false;
  const coverage = await store.coverage();
  const included = isPublic ? coverage.filter((c) => c.licence.redistributable) : coverage;
  const excluded = isPublic
    ? coverage.filter((c) => !c.licence.redistributable).map((c) => ({ key: c.key, licence: c.licence.id }))
    : [];
  if (isPublic) {
    if (coverage.length > 0 && included.length === 0) {
      throw new LicenceError(
        `Nothing to export publicly: none of the ${coverage.length} stored series is redistributable.`,
      );
    }
    for (const c of included) assertRedistributable(c.licence, c.key);
  }

  const outDir = resolve(options.outDir);
  const outputs = [MANIFEST_FILE, SERIES_DIR, ...Object.values(DATA_FILES)];
  // Leftovers of an earlier export could hold series this one leaves out (for example restricted ones), so they are
  // removed; but only when they are ours, so an export into a directory with its own `series/` deletes nothing.
  if (outputs.some((name) => existsSync(join(outDir, name))) && !isEarlierExport(outDir)) {
    throw new ConfigError(
      `${outDir} already holds ${outputs.join(', ')} or some of them, but no gridlens export manifest; ` +
        'choose an empty directory or one an earlier export wrote.',
    );
  }
  mkdirSync(outDir, { recursive: true });
  for (const name of outputs) {
    rmSync(join(outDir, name), { recursive: true, force: true });
  }

  const files: string[] = [];
  const entries: ManifestSeries[] = included.map(manifestEntry);
  let data: string | undefined;
  if (options.format === 'json') {
    mkdirSync(join(outDir, SERIES_DIR), { recursive: true });
    const used = new Set<string>();
    for (const [i, c] of included.entries()) {
      const entry = entries[i] as ManifestSeries;
      const file = `${SERIES_DIR}/${uniqueName(fileStem(c), used)}.json`;
      const series = await store.readSeries(c);
      const body: SeriesFile = { ...entry, points: series.points.map((p): [string, number | null] => [toIso(p.t), p.v]) };
      writeFileSync(join(outDir, file), JSON.stringify(body));
      entry.file = file;
      files.push(file);
    }
  } else {
    data = DATA_FILES[options.format];
    await copyPoints(store, join(outDir, data), options.format, isPublic);
    files.push(data);
  }

  const manifest: Manifest = {
    format: EXPORT_FORMAT_ID,
    version: EXPORT_FORMAT_VERSION,
    generatedAt: toIso((options.now ?? Date.now)()),
    public: isPublic,
    dataFormat: options.format,
    ...(data !== undefined ? { data } : {}),
    licences: licences(included),
    series: entries.map(({ file, ...rest }) => (file !== undefined ? { file, ...rest } : rest)),
  };
  writeFileSync(join(outDir, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);
  files.unshift(MANIFEST_FILE);
  return { outDir, manifest, excluded, files };
}

async function copyPoints(store: Store, path: string, format: 'parquet' | 'csv', isPublic: boolean): Promise<void> {
  const keys = KEY_COLUMNS.join(', ');
  const filter = isPublic ? `SEMI JOIN (SELECT ${keys} FROM coverage WHERE redistributable) c USING (${keys})` : '';
  // Parquet keeps real timestamps; CSV gets ISO 8601 UTC text, which every tool reads the same way.
  const ts = format === 'csv' ? `${isoSql('ts')} AS ts` : 'ts';
  const fetched = format === 'csv' ? `${isoSql('fetched_at')} AS fetched_at` : 'fetched_at';
  // The store keeps '' for "no counterpart area / production type"; exports say NULL, like the JSON format.
  const columns = KEY_COLUMNS.map((c) => (c === 'area_to' || c === 'psr_type' ? `NULLIF(points.${c}, '') AS ${c}` : `points.${c}`));
  const select = `
    SELECT ${columns.join(', ')}, unit, ${ts}, value, licence, licence_attribution, licence_url, redistributable, ${fetched}
    FROM points ${filter}
    ORDER BY ${keys}, points.ts`;
  const options = format === 'csv' ? `(FORMAT csv, HEADER true)` : `(FORMAT parquet)`;
  await store.run(`COPY (${select}) TO '${path.replaceAll("'", "''")}' ${options}`);
}

function manifestEntry(c: CoverageRow): ManifestSeries {
  return {
    key: c.key,
    source: c.source,
    metric: c.metric,
    area: c.area,
    ...(c.areaTo !== undefined ? { areaTo: c.areaTo } : {}),
    ...(c.psrType !== undefined ? { psrType: c.psrType } : {}),
    resolution: c.resolution,
    unit: c.unit,
    licence: c.licence,
    first: toIso(c.first),
    last: toIso(c.last),
    count: c.points,
    nulls: c.nulls,
  };
}

function licences(rows: CoverageRow[]): ManifestLicence[] {
  const byKey = new Map<string, ManifestLicence>();
  for (const r of rows) {
    const l = r.licence;
    const k = JSON.stringify([l.id, l.attribution, l.url ?? null, l.redistributable]);
    const entry = byKey.get(k) ?? { ...l, sources: [] };
    if (!entry.sources.includes(r.source)) entry.sources.push(r.source);
    byKey.set(k, entry);
  }
  return [...byKey.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** A file name that is safe on Windows and readable: `entsoe.price.dayAhead.CZ.PT60M`. */
function fileStem(c: CoverageRow): string {
  const parts = [c.source, c.metric, c.area];
  if (c.areaTo !== undefined) parts.push(`to-${c.areaTo}`);
  if (c.psrType !== undefined) parts.push(`psr-${c.psrType}`);
  parts.push(c.resolution);
  return parts.map((p) => p.replace(/[^A-Za-z0-9_-]/g, '_')).join('.');
}

function uniqueName(stem: string, used: Set<string>): string {
  let name = stem;
  for (let n = 2; used.has(name.toLowerCase()); n++) name = `${stem}~${n}`;
  used.add(name.toLowerCase());
  return name;
}

/** Whether `dir` holds the manifest of an earlier gridlens export. */
function isEarlierExport(dir: string): boolean {
  try {
    const doc: unknown = JSON.parse(readFileSync(join(dir, MANIFEST_FILE), 'utf8'));
    return typeof doc === 'object' && doc !== null && (doc as { format?: unknown }).format === EXPORT_FORMAT_ID;
  } catch {
    return false;
  }
}
