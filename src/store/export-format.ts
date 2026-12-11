/**
 * The JSON export format, version 1 (design §7): types and constants a reader needs, with no `node:` imports so a
 * browser can use them. Readers must ignore fields they do not know; a new field is not an incompatible change.
 */
import type { Licence } from '../core/licence.js';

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
