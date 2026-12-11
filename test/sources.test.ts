import { describe, expect, it } from 'vitest';
import { HttpClient } from '../src/http/client.js';
import {
  AdapterRegistry,
  createDefaultRegistry,
  createHttpClient,
  type SourceAdapter,
  type SourceDescriptor,
} from '../src/sources/index.js';
import { fakeDescriptor } from './helpers/fake-adapter.js';

function adapter(id: string, descriptor: SourceDescriptor = fakeDescriptor(id)): SourceAdapter {
  return { id, descriptor, capabilities: () => [], fetch: async () => [] };
}

describe('AdapterRegistry', () => {
  it('registers, looks up and lists adapters sorted by id', () => {
    const registry = new AdapterRegistry().register(adapter('neso')).register(adapter('entsoe'));
    expect(registry.has('entsoe')).toBe(true);
    expect(registry.has('fingrid')).toBe(false);
    expect(registry.get('neso')?.id).toBe('neso');
    expect(registry.get('odre')).toBeUndefined();
    expect(registry.list().map((a) => a.id)).toEqual(['entsoe', 'neso']);
  });

  it('refuses a duplicate id', () => {
    const registry = new AdapterRegistry().register(adapter('entsoe'));
    expect(() => registry.register(adapter('entsoe'))).toThrow(/already registered/);
  });

  it('refuses an adapter whose descriptor names another source', () => {
    expect(() => new AdapterRegistry().register(adapter('neso', fakeDescriptor('odre')))).toThrow(RangeError);
  });

  it('derives the descriptors and the rate limits from the registered adapters', () => {
    const slow = fakeDescriptor('slow', { rateLimit: { requests: 1, intervalMs: 5000 } });
    const registry = new AdapterRegistry().register(adapter('slow', slow)).register(adapter('fast'));
    expect(registry.descriptors().map((d) => d.id)).toEqual(['fast', 'slow']);
    expect(registry.rateLimits()).toEqual({
      fast: { requests: 1000, intervalMs: 1000 },
      slow: { requests: 1, intervalMs: 5000 },
    });
  });
});

describe('default registry', () => {
  it('registers ENTSO-E and the national adapters', () => {
    expect(createDefaultRegistry().list().map((a) => a.id)).toEqual([
      'energinet',
      'energy-charts',
      'entsoe',
      'fingrid',
      'neso',
      'odre',
    ]);
  });

  it('gives every source a descriptor with a homepage, a rate limit and a licence', () => {
    for (const d of createDefaultRegistry().descriptors()) {
      expect(d.homepage, d.id).toMatch(/^https:\/\//);
      expect(d.name, d.id).not.toBe('');
      expect(d.rateLimit.requests, d.id).toBeGreaterThan(0);
      expect(d.rateLimit.intervalMs, d.id).toBeGreaterThan(0);
      expect(typeof d.licence.redistributable, d.id).toBe('boolean');
      expect(Object.isFrozen(d), d.id).toBe(true);
    }
  });

  it('names key variables only for sources that need a key', () => {
    const keys = Object.fromEntries(createDefaultRegistry().descriptors().map((d) => [d.id, d.keyEnv]));
    expect(keys).toEqual({
      energinet: undefined,
      'energy-charts': undefined,
      entsoe: 'ENTSOE_API_TOKEN',
      fingrid: 'FINGRID_API_KEY',
      neso: undefined,
      odre: undefined,
    });
  });
});

describe('createHttpClient', () => {
  it('throttles every registered source to its descriptor rate limit', () => {
    const registry = createDefaultRegistry();
    const http = createHttpClient(registry);
    expect(http).toBeInstanceOf(HttpClient);
    for (const d of registry.descriptors()) expect(http.rateLimit(d.id), d.id).toEqual(d.rateLimit);
  });

  it('lets an explicit rate limit win over the descriptor', () => {
    const http = createHttpClient(createDefaultRegistry(), { rateLimits: { neso: { requests: 1, intervalMs: 1 } } });
    expect(http.rateLimit('neso')).toEqual({ requests: 1, intervalMs: 1 });
  });
});
