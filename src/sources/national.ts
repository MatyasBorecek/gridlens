import type { RateLimit } from '../http/rate-limit.js';
import type { SourceId } from '../core/series.js';
import { EnergyChartsAdapter, ENERGY_CHARTS_RATE_LIMIT } from './energy-charts/index.js';
import { EnerginetAdapter, ENERGINET_RATE_LIMIT } from './energinet/index.js';
import { FingridAdapter, FINGRID_RATE_LIMIT } from './fingrid/index.js';
import { NesoAdapter, NESO_RATE_LIMIT } from './neso/index.js';
import { OdreAdapter, ODRE_RATE_LIMIT } from './odre/index.js';
import type { SourceAdapter } from './types.js';

export { EnergyChartsAdapter } from './energy-charts/index.js';
export { EnerginetAdapter } from './energinet/index.js';
export { FingridAdapter } from './fingrid/index.js';
export { NesoAdapter } from './neso/index.js';
export { OdreAdapter } from './odre/index.js';

/** The national open-data adapters (design §9). */
export function nationalAdapters(): SourceAdapter[] {
  return [new EnergyChartsAdapter(), new EnerginetAdapter(), new NesoAdapter(), new OdreAdapter(), new FingridAdapter()];
}

/** Client-side rate limits per national source, from each provider's published limits; pass to `HttpClient`. */
export const NATIONAL_RATE_LIMITS: Readonly<Partial<Record<SourceId, RateLimit>>> = Object.freeze({
  'energy-charts': ENERGY_CHARTS_RATE_LIMIT,
  energinet: ENERGINET_RATE_LIMIT,
  neso: NESO_RATE_LIMIT,
  odre: ODRE_RATE_LIMIT,
  fingrid: FINGRID_RATE_LIMIT,
});
