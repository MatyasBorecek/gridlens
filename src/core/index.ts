// Public core API. Exports are listed explicitly so internal helpers stay private.
export {
  ConfigError,
  GridlensError,
  HttpError,
  LicenceError,
  NoDataError,
  ParseError,
  RateLimitError,
} from './errors.js';
export {
  RESOLUTIONS,
  compareResolution,
  isCalendarResolution,
  isResolution,
  parseResolution,
  resolutionMs,
} from './resolution.js';
export type { CalendarResolution, Resolution } from './resolution.js';
export {
  DAY_MS,
  DELIVERY_TIME_ZONE,
  HOUR_MS,
  addDays,
  addResolution,
  deliveryDay,
  deliveryDayOf,
  formatInTimeZone,
  isValidTimeZone,
  localDate,
  parseInstant,
  parseIsoDate,
  periodsInDeliveryDay,
  startOfCalendarPeriod,
  toIso,
  zonedMidnightUtc,
} from './time.js';
export type { DeliveryDay, Interval } from './time.js';
export {
  METRICS,
  METRIC_IDS,
  aggregationForUnit,
  getMetric,
  isMetricId,
  isPsrType,
  isUnitForMetric,
  metricShapeIssue,
} from './metrics.js';
export type { Aggregation, MetricId, MetricInfo, Unit } from './metrics.js';
export {
  UNKNOWN_LICENCE,
  assertRedistributable,
  isRedistributable,
} from './licence.js';
export type { Licence } from './licence.js';
export {
  assertValidSeries,
  compareSeries,
  findGaps,
  isSourceId,
  mergeSeries,
  resample,
  seriesKey,
  sliceSeries,
  validateSeries,
} from './series.js';
export type { FindGapsOptions, Point, ResampleOptions, Series, SourceId } from './series.js';
export { eicCheckChar, isValidEic } from './eic.js';
export {
  BORDERS,
  SYNC_AREAS,
  ZONES,
  findZoneByEic,
  getZone,
  isSyncArea,
  isZoneValidAt,
  listZones,
  neighbours,
  syncAreaAt,
} from './zones.js';
export type { ListZonesOptions, SyncArea, SyncAreaPeriod, Zone } from './zones.js';
export { latestOutageVersions } from './outage.js';
export type { Outage, OutageAssetKind, OutageKind, OutageStatus } from './outage.js';
