import type { SourceId } from '../core/series.js';
import { EntsoeAdapter } from './entsoe/adapter.js';
import type { SourceAdapter } from './types.js';

/** Adapters by source id. Registering the same id twice is a programming error. */
export class AdapterRegistry {
  readonly #adapters = new Map<SourceId, SourceAdapter>();

  register(adapter: SourceAdapter): this {
    if (this.#adapters.has(adapter.id)) {
      throw new Error(`An adapter for source '${adapter.id}' is already registered.`);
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
}

/** The registry the CLI uses: ENTSO-E (S2); national sources follow in S4. */
export function createDefaultRegistry(): AdapterRegistry {
  return new AdapterRegistry().register(new EntsoeAdapter());
}
