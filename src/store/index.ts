// Public store API. SQL helpers and the schema DDL are internal.
export { MEMORY_STORE, Store } from './store.js';
export type {
  CoverageRow,
  OutageFetchWindow,
  OutageFilter,
  OutageReader,
  OutageUpsertResult,
  PointsFileFormat,
  QueryResult,
  SeriesKeyFields,
  SeriesSelector,
  StoreOptions,
  StoreReader,
  UpsertResult,
} from './store.js';
export { SCHEMA_VERSION } from './schema.js';
export { exportStore } from './export.js';
export type { ExportOptions, ExportResult, ExportSource } from './export.js';
export {
  EXPORT_FORMATS,
  EXPORT_FORMAT_ID,
  EXPORT_FORMAT_VERSION,
  MANIFEST_FILE,
  SERIES_DIR,
  isExportFormat,
} from './export-format.js';
export type { ExportFormat, Manifest, ManifestLicence, ManifestSeries, SeriesFile } from './export-format.js';
export {
  parseFetchConfig,
  resolveDate,
  resolveFetchSpec,
  resolveOutageFetchSpec,
  runFetchJob,
  runOutageFetchJob,
} from './fetch.js';
export type {
  FetchJob,
  FetchJobOptions,
  FetchJobResult,
  FetchSpec,
  OutageFetchJob,
  OutageFetchJobResult,
  OutageFetchSpec,
  ResolveOptions,
} from './fetch.js';
