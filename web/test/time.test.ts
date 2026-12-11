import { describe, expect, it } from 'vitest';
import {
  axisTicks,
  cetHour,
  deliveryDayHours,
  deliveryDaysBetween,
  formatClock,
  formatDateTime,
  formatDeliveryDay,
  offsetLabel,
  periodInterval,
  resolveTimeZone,
} from '../src/data/time.js';

const H = 3_600_000;
const at = (iso: string): number => Date.parse(iso);

describe('delivery days (CET)', () => {
  it('has 23 hours on the spring DST day, 25 on the autumn one, 24 otherwise', () => {
    expect(deliveryDayHours('2025-03-30')).toBe(23);
    expect(deliveryDayHours('2025-10-26')).toBe(25);
    expect(deliveryDayHours('2025-10-25')).toBe(24);
    expect(deliveryDayHours('2024-02-29')).toBe(24);
  });

  it('maps a period of days to its UTC interval, in either order', () => {
    expect(periodInterval('2025-10-25', '2025-10-26')).toEqual({ start: at('2025-10-24T22:00:00Z'), end: at('2025-10-26T23:00:00Z') });
    expect(periodInterval('2025-10-26', '2025-10-25')).toEqual(periodInterval('2025-10-25', '2025-10-26'));
    const spring = periodInterval('2025-03-30', '2025-03-30');
    expect((spring.end - spring.start) / H).toBe(23);
  });

  it('lists the delivery days a UTC span touches', () => {
    // 23:00 UTC on 25 Oct is already 26 Oct in CET (UTC+2 until 01:00 UTC on 26 Oct).
    expect(deliveryDaysBetween(at('2025-10-24T22:00:00Z'), at('2025-10-25T22:00:00Z'))).toEqual(['2025-10-25', '2025-10-26']);
    expect(deliveryDaysBetween(at('2025-10-25T00:00:00Z'), at('2025-10-24T00:00:00Z'))).toEqual([]);
  });

  it('labels DST days with their hour count', () => {
    expect(formatDeliveryDay('2025-10-26')).toBe('Sun, 26 Oct 2025 (25 h)');
    expect(formatDeliveryDay('2025-03-30', false)).toBe('Sun 30 Mar (23 h)');
    expect(formatDeliveryDay('2025-10-27')).toBe('Mon, 27 Oct 2025');
  });

  it('gives CET hour 2 twice on the autumn day and never on the spring day', () => {
    const autumn = Array.from({ length: 25 }, (_, i) => cetHour(at('2025-10-25T22:00:00Z') + i * H));
    expect(autumn.filter((h) => h === 2)).toHaveLength(2);
    expect(autumn[0]).toBe(0);
    expect(autumn[24]).toBe(23);
    const spring = Array.from({ length: 23 }, (_, i) => cetHour(at('2025-03-29T23:00:00Z') + i * H));
    expect(spring).not.toContain(2);
    expect(new Set(spring).size).toBe(23);
  });
});

describe('display time zones', () => {
  it('resolves local, CET and UTC', () => {
    expect(resolveTimeZone('local', 'Europe/Helsinki')).toBe('Europe/Helsinki');
    expect(resolveTimeZone('local', undefined)).toBe('Europe/Brussels');
    expect(resolveTimeZone('cet', 'Europe/London')).toBe('Europe/Brussels');
    expect(resolveTimeZone('utc', 'Europe/London')).toBe('UTC');
  });

  it('formats offsets and clock times without changing the UTC instant', () => {
    const t = at('2025-10-26T00:30:00Z');
    expect(offsetLabel(t, 'Europe/Brussels')).toBe('UTC+2');
    expect(offsetLabel(at('2025-10-26T01:30:00Z'), 'Europe/Brussels')).toBe('UTC+1');
    expect(offsetLabel(t, 'UTC')).toBe('UTC');
    expect(offsetLabel(t, 'Asia/Kolkata')).toBe('UTC+5:30');
    expect(formatClock(t, 'Europe/Brussels')).toBe('02:30');
    expect(formatClock(at('2025-10-26T01:30:00Z'), 'Europe/Brussels')).toBe('02:30');
    expect(formatClock(t, 'Europe/London')).toBe('01:30');
    expect(formatDateTime(t, 'UTC')).toBe('Sun, 26 Oct 2025, 00:30 UTC');
  });
});

describe('axisTicks', () => {
  it('shows 02:00 twice on the autumn DST day, as the clock does', () => {
    const ticks = axisTicks(at('2025-10-25T22:00:00Z'), at('2025-10-26T04:00:00Z'), 'Europe/Brussels', 8);
    expect(ticks.map((t) => t.label)).toEqual(['Sun 26 Oct', '01:00', '02:00', '02:00', '03:00', '04:00', '05:00']);
    expect(ticks[0]!.major).toBe(true);
  });

  it('skips 02:00 on the spring DST day', () => {
    const ticks = axisTicks(at('2025-03-29T23:00:00Z'), at('2025-03-30T03:00:00Z'), 'Europe/Brussels', 8);
    expect(ticks.map((t) => t.label)).toEqual(['Sun 30 Mar', '01:00', '03:00', '04:00', '05:00']);
  });

  it('places day ticks at local midnight in the chosen zone', () => {
    const ticks = axisTicks(at('2025-10-20T00:00:00Z'), at('2025-10-30T00:00:00Z'), 'Europe/Helsinki', 6);
    expect(ticks.length).toBeGreaterThan(1);
    expect(ticks.length).toBeLessThanOrEqual(6);
    for (const t of ticks) {
      expect(formatClock(t.t, 'Europe/Helsinki')).toBe('00:00');
      expect(t.major).toBe(true);
    }
  });

  it('returns nothing for an empty span', () => {
    expect(axisTicks(10, 10, 'UTC')).toEqual([]);
  });
});
