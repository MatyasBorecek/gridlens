/**
 * Where an export comes from (a URL, a folder the user picked, or the bundled sample) and the dataset built from it.
 * Series files are read lazily and cached; each one passes the licence gate again before it is returned.
 */
import { MANIFEST_FILE } from '../../../src/store/export-format.js';
import { assertSeriesAllowed, gateSeries } from './gate.js';
import { ExportError, parseManifest, parseSeriesFile, type ParsedManifest, type ParsedSeries, type SeriesMeta } from './parse.js';

export type DataSourceKind = 'url' | 'files' | 'sample';

/** Reads JSON files of one export by their path relative to the export directory. */
export interface DataSource {
  kind: DataSourceKind;
  label: string;
  readJson(path: string): Promise<unknown>;
}

/**
 * True for a plain relative path inside the export (`series/x.json`): no scheme, no leading slash, no `..`. A
 * manifest cannot make the dashboard read anything outside its own export.
 */
export function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.length > 512) return false;
  if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith('/') || path.startsWith('\\')) return false;
  return path.split(/[\\/]/).every((seg) => seg !== '..' && seg !== '');
}

function parseJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw new ExportError('invalid', `${path} is not valid JSON.`, { cause });
  }
}

/** An export served over HTTP: `base` is the URL of the export directory. */
export function urlSource(base: string, label = base): DataSource {
  const dir = base.endsWith('/') ? base : `${base}/`;
  return {
    kind: 'url',
    label,
    async readJson(path) {
      const url = new URL(path, new URL(dir, globalThis.location?.href ?? 'http://localhost/'));
      let res: Response;
      try {
        res = await fetch(url, { headers: { accept: 'application/json' } });
      } catch (cause) {
        throw new ExportError('missing', `Could not load ${path}.`, { cause });
      }
      if (!res.ok) throw new ExportError('missing', `Could not load ${path} (HTTP ${res.status}).`);
      return parseJson(await res.text(), path);
    },
  };
}

/** Minimal shape of a picked file, so tests can pass plain objects. */
export interface PickedFile {
  name: string;
  webkitRelativePath?: string;
  text(): Promise<string>;
}

/**
 * An export folder the user picked (`<input webkitdirectory>`). Paths are matched relative to the folder holding
 * `manifest.json`, wherever it sits inside the picked tree.
 */
export function fileSource(files: Iterable<PickedFile>, label = 'Local export'): DataSource {
  const all = [...files].map((f) => ({ file: f, path: (f.webkitRelativePath || f.name).replace(/\\/g, '/') }));
  const manifest = all
    .filter((f) => f.path === MANIFEST_FILE || f.path.endsWith(`/${MANIFEST_FILE}`))
    .sort((a, b) => a.path.length - b.path.length)[0];
  if (manifest === undefined) {
    throw new ExportError('missing', `The selected folder has no ${MANIFEST_FILE}. Pick the folder written by gridlens export.`);
  }
  const root = manifest.path.slice(0, manifest.path.length - MANIFEST_FILE.length);
  const byPath = new Map<string, PickedFile>();
  for (const f of all) if (f.path.startsWith(root)) byPath.set(f.path.slice(root.length), f.file);
  return {
    kind: 'files',
    label,
    async readJson(path) {
      const file = byPath.get(path.replace(/\\/g, '/'));
      if (file === undefined) throw new ExportError('missing', `The export has no file ${path}.`);
      return parseJson(await file.text(), path);
    },
  };
}

/** The bundled sample: every file of a JSON export, keyed by its relative path. */
export interface SampleBundle {
  label?: string;
  files: Record<string, unknown>;
}

export function bundleSource(bundle: SampleBundle, label = bundle.label ?? 'Sample data'): DataSource {
  return {
    kind: 'sample',
    label,
    async readJson(path) {
      if (!Object.hasOwn(bundle.files, path)) throw new ExportError('missing', `The sample has no file ${path}.`);
      return bundle.files[path];
    },
  };
}

/** A loaded export: the gated manifest plus lazy access to the series files. */
export class Dataset {
  readonly visible: readonly SeriesMeta[];
  readonly hidden: readonly SeriesMeta[];
  readonly #cache = new Map<string, Promise<ParsedSeries>>();

  private constructor(
    readonly source: DataSource,
    readonly manifest: ParsedManifest,
  ) {
    const { visible, hidden } = gateSeries(manifest.series);
    this.visible = visible;
    this.hidden = hidden;
  }

  static async open(source: DataSource): Promise<Dataset> {
    return new Dataset(source, parseManifest(await source.readJson(MANIFEST_FILE)));
  }

  /** Reads one series file. Rejects series the gate hides, files outside the export and files that fail the gate. */
  series(meta: SeriesMeta): Promise<ParsedSeries> {
    let p = this.#cache.get(meta.key);
    if (p === undefined) {
      p = this.#load(meta);
      this.#cache.set(meta.key, p);
      // A failed read may be retried later (another view, a reload of the folder).
      p.catch(() => this.#cache.delete(meta.key));
    }
    return p;
  }

  async #load(meta: SeriesMeta): Promise<ParsedSeries> {
    if (!this.visible.includes(meta)) {
      throw new ExportError('licence', `Series ${meta.key} is not redistributable; it is not shown.`);
    }
    if (meta.file === undefined || !isSafeRelativePath(meta.file)) {
      throw new ExportError('missing', `Series ${meta.key} has no readable file in the manifest.`);
    }
    const parsed = parseSeriesFile(await this.source.readJson(meta.file), meta);
    assertSeriesAllowed(meta, parsed);
    return parsed;
  }

  /**
   * Reads several series; a series whose file is missing or broken is reported in `failed` instead of failing the
   * whole view.
   */
  async seriesMany(metas: readonly SeriesMeta[]): Promise<{ loaded: ParsedSeries[]; failed: { meta: SeriesMeta; error: Error }[] }> {
    const results = await Promise.allSettled(metas.map((m) => this.series(m)));
    const loaded: ParsedSeries[] = [];
    const failed: { meta: SeriesMeta; error: Error }[] = [];
    results.forEach((r, i) => {
      if (r.status === 'fulfilled') loaded.push(r.value);
      else failed.push({ meta: metas[i]!, error: r.reason instanceof Error ? r.reason : new Error(String(r.reason)) });
    });
    return { loaded, failed };
  }
}
