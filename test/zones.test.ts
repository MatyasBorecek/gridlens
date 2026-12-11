import { describe, expect, it } from 'vitest';
import {
  BORDERS,
  ZONES,
  deliveryDay,
  eicCheckChar,
  findZoneByEic,
  getZone,
  isValidEic,
  isValidTimeZone,
  listZones,
  neighbours,
  syncAreaAt,
} from '../src/core/index.js';

const at = (s: string): number => Date.parse(s);

describe('EIC codes', () => {
  it('every registry code has a valid check character', () => {
    for (const zone of ZONES) expect(isValidEic(zone.eic), `${zone.code} ${zone.eic}`).toBe(true);
  });

  it('computes check characters of known codes', () => {
    expect(eicCheckChar('10YCZ-CEPS-----')).toBe('N');
    expect(eicCheckChar('10Y1001A1001A82')).toBe('H');
  });

  it('rejects malformed codes', () => {
    expect(isValidEic('10YCZ-CEPS-----A')).toBe(false);
    expect(isValidEic('10YCZ-CEPS----N')).toBe(false);
    expect(isValidEic('10ycz-ceps-----n')).toBe(false);
    expect(isValidEic('10YCZ_CEPS-----N')).toBe(false);
    expect(() => eicCheckChar('short')).toThrow(RangeError);
  });
});

describe('zone registry', () => {
  it('has unique codes and EICs and valid time zones', () => {
    expect(new Set(ZONES.map((z) => z.code)).size).toBe(ZONES.length);
    // DE-LU and DE-AT-LU differ; EICs must be unique across the registry.
    expect(new Set(ZONES.map((z) => z.eic)).size).toBe(ZONES.length);
    for (const zone of ZONES) {
      expect(isValidTimeZone(zone.timeZone), zone.timeZone).toBe(true);
      for (const c of zone.countries) expect(c).toMatch(/^[A-Z]{2}$/);
    }
  });

  it('looks up by code and EIC, case-insensitively', () => {
    expect(getZone('cz')?.eic).toBe('10YCZ-CEPS-----N');
    expect(findZoneByEic('10ycz-ceps-----n')?.code).toBe('CZ');
    expect(getZone('XX')).toBeUndefined();
  });

  it('borders refer to registry zones and are symmetric through neighbours()', () => {
    const codes = new Set(ZONES.map((z) => z.code));
    for (const [a, b] of BORDERS) {
      expect(codes.has(a), a).toBe(true);
      expect(codes.has(b), b).toBe(true);
      expect(neighbours(a)).toContain(b);
      expect(neighbours(b)).toContain(a);
    }
    expect(neighbours('CZ')).toEqual([...neighbours('CZ')].sort());
    expect(neighbours('CZ')).toContain('DE-LU');
  });

  it('lists by country and synchronous area', () => {
    expect(listZones({ country: 'se' }).map((z) => z.code)).toEqual(['SE1', 'SE2', 'SE3', 'SE4']);
    expect(listZones({ country: 'GB' }).map((z) => z.code)).toContain('IE-SEM');
    expect(listZones({ syncArea: 'NORDIC' }).every((z) => z.syncArea === 'NORDIC')).toBe(true);
    expect(listZones({ syncArea: 'BALTIC' })).toEqual([]);
  });

  it('keeps former zones out unless asked', () => {
    expect(listZones().map((z) => z.code)).not.toContain('DE-AT-LU');
    expect(listZones({ includeHistorical: true }).map((z) => z.code)).toContain('DE-AT-LU');
  });

  it('applies the DE-AT-LU split on 1 Oct 2018', () => {
    const before = listZones({ at: deliveryDay('2018-09-30').start, country: 'AT' }).map((z) => z.code);
    const after = listZones({ at: deliveryDay('2018-10-01').start, country: 'AT' }).map((z) => z.code);
    expect(before).toEqual(['DE-AT-LU']);
    expect(after).toEqual(['AT']);
  });

  it('dates the Baltic move from BALTIC to CE', () => {
    const lt = getZone('LT');
    expect(lt).toBeDefined();
    if (!lt) return;
    expect(syncAreaAt(lt, at('2025-02-09T12:04:59Z'))).toBe('BALTIC');
    expect(syncAreaAt(lt, at('2025-02-09T12:05:00Z'))).toBe('CE');
    expect(listZones({ syncArea: 'BALTIC', at: at('2024-06-01T00:00:00Z') }).map((z) => z.code).sort()).toEqual([
      'EE',
      'LT',
      'LV',
    ]);
  });

  it('records Ukraine and Moldova only from 16 Mar 2022', () => {
    const md = getZone('MD');
    expect(md).toBeDefined();
    if (!md) return;
    expect(syncAreaAt(md, at('2022-03-16T12:00:00Z'))).toBe('CE');
    expect(syncAreaAt(md, at('2022-03-14T12:00:00Z'))).toBeUndefined();
    expect(syncAreaAt(getZone('CZ')!, 0)).toBe('CE');
  });
});
