/**
 * Reads the JSON export (design §7, `src/store/export-format.ts`). Readers ignore fields they do not know, so every
 * object is copied field by field instead of being trusted as a whole. Times become UTC epoch milliseconds here and
 * stay UTC until the display layer.
 */
import type { Licence } from '../../../src/core/licence.js';
import { parseInstant } from '../../../src/core/time.js';
import { EXPORT_FORMAT_ID, EXPORT_FORMAT_VERSION } from '../../../src/store/export-format.js';

export type ExportErrorKind = 'format' | 'version' | 'invalid' | 'missing' | 'licence';

/** Anything wrong with an export: not an export, a newer format version, a broken or missing file. */
export class ExportError extends Error {
  override readonly name = 'ExportError';
  constructor(
    readonly kind: ExportErrorKind,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** One series of the manifest, with times as UTC epoch milliseconds. */
export interface SeriesMeta {
  key: string;
  source: string;
  metric: string;
  area: string;
  areaTo?: string;
  psrType?: string;
  resolution: string;
  unit: string;
  licence: Licence;
  first: number;
  last: number;
  count: number;
  nulls: number;
  /** Path of the series file, relative to the export directory. */
  file?: string;
}

export interface ManifestLicenceEntry extends Licence {
  sources: string[];
}

export interface ParsedManifest {
  version: number;
  generatedAt: number | null;
  public: boolean;
  dataFormat: string;
  licences: ManifestLicenceEntry[];
  series: SeriesMeta[];
  /** Series entries that were dropped because they lacked required fields. */
  invalid: number;
}

/** The points of one series file: parallel arrays sorted by time. */
export interface ParsedSeries {
  /** The manifest entry of the series (the file must agree with it). */
  meta: SeriesMeta;
  /** The licence the series file itself declares; the licence gate checks it next to the manifest's. */
  fileLicence: Licence;
  times: number[];
  values: (number | null)[];
  /** Points that were dropped because their time or value could not be read. */
  invalid: number;
}

/** Used when a licence is missing or unreadable: unknown means not redistributable. */
const UNREADABLE_LICENCE: Licence = Object.freeze({
  id: 'RESTRICTED',
  attribution: 'Licence missing or unreadable',
  redistributable: false,
});

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function count(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : 0;
}

function instant(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return parseInstant(value);
  } catch {
    return undefined;
  }
}

/** Copies the known licence fields. `redistributable` must be literally `true` to count. */
export function parseLicence(value: unknown): Licence {
  if (!isObject(value)) return UNREADABLE_LICENCE;
  const id = str(value['id']);
  const attribution = str(value['attribution']);
  if (id === undefined || attribution === undefined) return UNREADABLE_LICENCE;
  const url = str(value['url']);
  const licence: Licence = { id, attribution, redistributable: value['redistributable'] === true };
  if (url !== undefined && /^https?:\/\//i.test(url)) licence.url = url;
  return licence;
}

/** One manifest or series-file entry, or `undefined` when a required field is missing. */
export function parseSeriesMeta(value: unknown): SeriesMeta | undefined {
  if (!isObject(value)) return undefined;
  const key = str(value['key']);
  const source = str(value['source']);
  const metric = str(value['metric']);
  const area = str(value['area']);
  const resolution = str(value['resolution']);
  const first = instant(value['first']);
  const last = instant(value['last']);
  if (
    key === undefined ||
    source === undefined ||
    metric === undefined ||
    area === undefined ||
    resolution === undefined ||
    first === undefined ||
    last === undefined
  ) {
    return undefined;
  }
  const meta: SeriesMeta = {
    key,
    source,
    metric,
    area,
    resolution,
    unit: str(value['unit']) ?? '',
    licence: parseLicence(value['licence']),
    first,
    last,
    count: count(value['count']),
    nulls: count(value['nulls']),
  };
  const areaTo = str(value['areaTo']);
  const psrType = str(value['psrType']);
  const file = str(value['file']);
  if (areaTo !== undefined) meta.areaTo = areaTo;
  if (psrType !== undefined) meta.psrType = psrType;
  if (file !== undefined) meta.file = file;
  return meta;
}

/**
 * Checks the format id and version and reads the manifest. Throws `ExportError` for anything that is not a version 1
 * JSON export; drops (and counts) series entries it cannot read.
 */
export function parseManifest(value: unknown): ParsedManifest {
  if (!isObject(value) || value['format'] !== EXPORT_FORMAT_ID) {
    throw new ExportError('format', 'This is not a gridlens export: manifest.json has no "format": "gridlens-export".');
  }
  const version = value['version'];
  if (version !== EXPORT_FORMAT_VERSION) {
    throw new ExportError(
      'version',
      `Export format version ${JSON.stringify(version)} is not supported. This dashboard reads version ${EXPORT_FORMAT_VERSION}.`,
    );
  }
  const dataFormat = str(value['dataFormat']) ?? 'json';
  if (dataFormat !== 'json') {
    throw new ExportError(
      'format',
      `This export holds ${dataFormat} data. The dashboard reads the JSON export: gridlens export --format json --public.`,
    );
  }
  const rawSeries = Array.isArray(value['series']) ? (value['series'] as unknown[]) : [];
  const series: SeriesMeta[] = [];
  let invalid = 0;
  for (const entry of rawSeries) {
    const meta = parseSeriesMeta(entry);
    if (meta === undefined) invalid++;
    else series.push(meta);
  }
  const licences: ManifestLicenceEntry[] = [];
  if (Array.isArray(value['licences'])) {
    for (const entry of value['licences'] as unknown[]) {
      if (!isObject(entry)) continue;
      const licence = parseLicence(entry);
      if (licence === UNREADABLE_LICENCE) continue;
      const sources = Array.isArray(entry['sources']) ? entry['sources'].filter((s): s is string => typeof s === 'string') : [];
      licences.push({ ...licence, sources });
    }
  }
  return {
    version,
    generatedAt: instant(value['generatedAt']) ?? null,
    public: value['public'] === true,
    dataFormat,
    licences,
    series,
    invalid,
  };
}

/** Fields that identify a series and decide how its points are read; a series file must match its manifest entry. */
const IDENTITY_FIELDS = ['key', 'source', 'metric', 'area', 'areaTo', 'psrType', 'resolution', 'unit'] as const;

/**
 * Reads a series file. The file must describe the series the manifest announced (same key, source, area, resolution
 * and so on); the manifest entry is returned as `meta` and the file's own licence as `fileLicence`, so the licence
 * gate can check both. Unreadable points are dropped and counted.
 */
export function parseSeriesFile(value: unknown, expected: SeriesMeta): ParsedSeries {
  const meta = parseSeriesMeta(value);
  if (meta === undefined || !isObject(value)) {
    throw new ExportError('invalid', `Series file for ${expected.key} is not a valid series.`);
  }
  if (meta.key !== expected.key) {
    throw new ExportError('invalid', `Series file for ${expected.key} holds a different series (${meta.key}).`);
  }
  const mismatch = IDENTITY_FIELDS.find((f) => meta[f] !== expected[f]);
  if (mismatch !== undefined) {
    throw new ExportError('invalid', `Series file for ${expected.key} disagrees with the manifest on ${mismatch}.`);
  }
  const rawPoints = value['points'];
  if (!Array.isArray(rawPoints)) {
    throw new ExportError('invalid', `Series file for ${expected.key} has no points array.`);
  }
  const pairs: [number, number | null][] = [];
  let invalid = 0;
  for (const p of rawPoints as unknown[]) {
    if (!Array.isArray(p) || p.length < 2) {
      invalid++;
      continue;
    }
    const t = instant(p[0]);
    const v = p[1];
    if (t === undefined || (v !== null && (typeof v !== 'number' || !Number.isFinite(v)))) {
      invalid++;
      continue;
    }
    pairs.push([t, v as number | null]);
  }
  let sorted = true;
  for (let i = 1; i < pairs.length; i++) {
    if (pairs[i]![0] <= pairs[i - 1]![0]) {
      sorted = false;
      break;
    }
  }
  if (!sorted) {
    pairs.sort((a, b) => a[0] - b[0]);
    // Keep the first of duplicate times.
    for (let i = pairs.length - 1; i > 0; i--) {
      if (pairs[i]![0] === pairs[i - 1]![0]) {
        pairs.splice(i, 1);
        invalid++;
      }
    }
  }
  return { meta: expected, fileLicence: meta.licence, times: pairs.map((p) => p[0]), values: pairs.map((p) => p[1]), invalid };
}
