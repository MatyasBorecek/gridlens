import { HttpClient, type HttpClientOptions } from '../http/client.js';
import { EnergyChartsAdapter } from './energy-charts/index.js';
import { EnerginetAdapter } from './energinet/index.js';
import { EntsoeAdapter } from './entsoe/adapter.js';
import { FingridAdapter } from './fingrid/index.js';
import { NesoAdapter } from './neso/index.js';
import { OdreAdapter } from './odre/index.js';
import { AdapterRegistry } from './registry.js';

/**
 * Composition root of the sources (design §5): the only module that names every concrete adapter.
 */

/** The registry the CLI uses: ENTSO-E (design §6) and the national open-data adapters (design §9). */
export function createDefaultRegistry(): AdapterRegistry {
  return new AdapterRegistry()
    .register(new EntsoeAdapter())
    .register(new EnergyChartsAdapter())
    .register(new EnerginetAdapter())
    .register(new NesoAdapter())
    .register(new OdreAdapter())
    .register(new FingridAdapter());
}

/**
 * An `HttpClient` that throttles every source of `registry` to its descriptor's rate limit. `options.rateLimits`
 * entries win over the descriptors'.
 */
export function createHttpClient(registry: AdapterRegistry, options: HttpClientOptions = {}): HttpClient {
  return new HttpClient({ ...options, rateLimits: { ...registry.rateLimits(), ...options.rateLimits } });
}
