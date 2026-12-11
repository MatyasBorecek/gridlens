import type { SourceId } from '../core/series.js';
import type { SourceAdapter, SourceDescriptor } from './types.js';
import type { RateLimit } from '../http/rate-limit.js';

/**
 * Adapters by source id. It knows no concrete adapter: the default set is put together in `sources/default.ts`.
 * Registering the same id twice, or an adapter whose descriptor names another id, is a programming error.
 */
export class AdapterRegistry {
  readonly #adapters = new Map<SourceId, SourceAdapter>();

  register(adapter: SourceAdapter): this {
    if (adapter.descriptor.id !== adapter.id) {
      throw new RangeError(`Adapter '${adapter.id}' carries the descriptor of '${adapter.descriptor.id}'.`);
    }
    if (this.#adapters.has(adapter.id)) {
      throw new RangeError(`An adapter for source '${adapter.id}' is already registered.`);
    }
    this.#adapters.set(adapter.id, adapter);
    return this;
  }

  get(id: SourceId): SourceAdapter | undefined {
    return this.#adapters.get(id);
  }

  has(id: SourceId): boolean {
    return this.#adapters.has(id);
  }

  /** Registered adapters, sorted by id. */
  list(): SourceAdapter[] {
    return [...this.#adapters.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Descriptors of the registered adapters, sorted by id. */
  descriptors(): SourceDescriptor[] {
    return this.list().map((adapter) => adapter.descriptor);
  }

  /** Rate limit per registered source id, for `HttpClientOptions.rateLimits`. */
  rateLimits(): Record<SourceId, RateLimit> {
    return Object.fromEntries(this.list().map((adapter) => [adapter.id, adapter.descriptor.rateLimit]));
  }
}
