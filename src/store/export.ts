import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ConfigError, GridlensError, LicenceError } from '../core/errors.js';
import { isRedistributable } from '../core/licence.js';
import { toIso } from '../core/time.js';
import {
  EXPORT_FORMAT_ID,
  EXPORT_FORMAT_VERSION,
  MANIFEST_FILE,
  SERIES_DIR,
  type ExportFormat,
  type Manifest,
  type ManifestLicence,
  type ManifestSeries,
  type SeriesFile,
} from './export-format.js';
import type { CoverageRow, PointsFileFormat, Store, StoreReader } from './store.js';

const DATA_FILES: Record<PointsFileFormat, string> = { parquet: 'points.parquet', csv: 'points.csv' };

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

export interface ExportResult {
  outDir: string;
  manifest: Manifest;
  /** Series left out by `public` because they are not redistributable. */
  excluded: { key: string; licence: string }[];
  files: string[];
}

/** The store side an export needs: reading series, and writing the points file for Parquet and CSV. */
export type ExportSource = StoreReader & Pick<Store, 'copyPoints'>;

/**
 * Exports the store (design §7). Always writes `manifest.json`; Parquet and CSV put every point into one file
 * (`points.parquet`, `points.csv`), JSON writes one file per series under `series/`. A public export decides which
 * series go in once, with the licence gate `isRedistributable`, and every output uses that one list.
 */
export async function exportStore(store: ExportSource, options: ExportOptions): Promise<ExportResult> {
  const isPublic = options.public ?? false;
  const coverage = await store.coverage();
  const included = isPublic ? coverage.filter((c) => isRedistributable([c.licence])) : coverage;
  const excluded = isPublic
    ? coverage.filter((c) => !isRedistributable([c.licence])).map((c) => ({ key: c.key, licence: c.licence.id }))
    : [];
  if (isPublic && coverage.length > 0 && included.length === 0) {
    throw new LicenceError(
      `Nothing to export publicly: none of the ${coverage.length} stored series is redistributable.`,
    );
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
      if (series === undefined) {
        throw new GridlensError(`Series ${c.key} disappeared from the store during the export.`, 'STORE_CHANGED');
      }
      const body: SeriesFile = { ...entry, points: series.points.map((p): [string, number | null] => [toIso(p.t), p.v]) };
      writeFileSync(join(outDir, file), JSON.stringify(body));
      entry.file = file;
      files.push(file);
    }
  } else {
    data = DATA_FILES[options.format];
    await store.copyPoints(join(outDir, data), options.format, isPublic ? included : undefined);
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
