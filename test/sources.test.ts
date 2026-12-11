import { describe, expect, it } from 'vitest';
import { SOURCE_IDS } from '../src/core/series.js';
import { AdapterRegistry, SOURCE_CATALOG, createDefaultRegistry, getSourceInfo, type SourceAdapter } from '../src/sources/index.js';

function adapter(id: SourceAdapter['id']): SourceAdapter {
  return { id, capabilities: () => [], fetch: async () => [] };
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

  it('registers ENTSO-E and the national adapters by default', () => {
    expect(createDefaultRegistry().list().map((a) => a.id).sort()).toEqual(['energinet', 'energy-charts', 'entsoe', 'fingrid', 'neso', 'odre']);
  });
});

describe('source catalog', () => {
  it('has exactly one entry per source id', () => {
    expect(SOURCE_CATALOG.map((s) => s.id).sort()).toEqual([...SOURCE_IDS].sort());
  });

  it('names key variables only for sources that need a key', () => {
    expect(getSourceInfo('entsoe').keyEnv).toBe('ENTSOE_API_TOKEN');
    expect(getSourceInfo('fingrid').keyEnv).toBe('FINGRID_API_KEY');
    expect(getSourceInfo('energy-charts').keyEnv).toBeUndefined();
    for (const s of SOURCE_CATALOG) expect(s.homepage).toMatch(/^https:\/\//);
  });

  it('throws for an unknown id', () => {
    expect(() => getSourceInfo('nope' as never)).toThrow(/No catalog entry/);
  });

  it('is frozen', () => {
    expect(Object.isFrozen(SOURCE_CATALOG)).toBe(true);
    expect(Object.isFrozen(SOURCE_CATALOG[0])).toBe(true);
  });
});
