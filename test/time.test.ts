import { describe, expect, it } from 'vitest';
import {
  ParseError,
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
} from '../src/core/index.js';
import { localToUtc, tzOffsetMs, zonedParts } from '../src/core/time.js';

const H = 3_600_000;
const iso = (s: string): number => Date.parse(s);

describe('delivery day', () => {
  it('is 24 hours on a normal day, from 00:00 CET', () => {
    const d = deliveryDay('2025-01-15');
    expect(toIso(d.start)).toBe('2025-01-14T23:00:00.000Z');
    expect(toIso(d.end)).toBe('2025-01-15T23:00:00.000Z');
    expect(d.date).toBe('2025-01-15');
  });

  it('is 23 hours on the spring DST day', () => {
    const d = deliveryDay('2025-03-30');
    expect(toIso(d.start)).toBe('2025-03-29T23:00:00.000Z');
    expect(toIso(d.end)).toBe('2025-03-30T22:00:00.000Z');
    expect(d.end - d.start).toBe(23 * H);
  });

  it('is 25 hours on the autumn DST day', () => {
    const d = deliveryDay('2025-10-26');
    expect(toIso(d.start)).toBe('2025-10-25T22:00:00.000Z');
    expect(toIso(d.end)).toBe('2025-10-26T23:00:00.000Z');
    expect(d.end - d.start).toBe(25 * H);
  });

  it('counts 92, 96 and 100 quarter-hours', () => {
    expect(periodsInDeliveryDay('2025-03-30', 'PT15M')).toBe(92);
    expect(periodsInDeliveryDay('2025-06-01', 'PT15M')).toBe(96);
    expect(periodsInDeliveryDay('2025-10-26', 'PT15M')).toBe(100);
    expect(periodsInDeliveryDay('2025-10-26', 'PT60M')).toBe(25);
    expect(periodsInDeliveryDay('2025-03-30', 'PT60M')).toBe(23);
    expect(periodsInDeliveryDay('2025-03-30', 'P1D')).toBe(1);
  });

  it('rejects resolutions longer than a day', () => {
    expect(() => periodsInDeliveryDay('2025-03-30', 'P1M')).toThrow(RangeError);
  });

  it('accepts an instant and finds the day it belongs to', () => {
    // 23:30 UTC on 14 Jan is 00:30 CET on 15 Jan.
    expect(deliveryDayOf(iso('2025-01-14T23:30:00Z')).date).toBe('2025-01-15');
    expect(deliveryDay(iso('2025-01-14T22:59:59Z')).date).toBe('2025-01-14');
    // During the repeated hour of the autumn day.
    expect(deliveryDayOf(iso('2025-10-26T01:30:00Z')).date).toBe('2025-10-26');
  });

  it('rejects invalid dates', () => {
    expect(() => deliveryDay('2025-02-30')).toThrow(ParseError);
    expect(() => deliveryDay('2025-2-3')).toThrow(ParseError);
  });
});

describe('time zones', () => {
  it('converts local time to UTC around DST', () => {
    const p = { year: 2025, month: 3, day: 30, hour: 1, minute: 30, second: 0, millisecond: 0 };
    expect(toIso(localToUtc(p, 'Europe/Brussels'))).toBe('2025-03-30T00:30:00.000Z');
    // 02:30 does not exist on the spring day: mapped forward to 03:30 CEST.
    expect(toIso(localToUtc({ ...p, hour: 2 }, 'Europe/Brussels'))).toBe('2025-03-30T01:30:00.000Z');
    expect(toIso(localToUtc({ ...p, hour: 3 }, 'Europe/Brussels'))).toBe('2025-03-30T01:30:00.000Z');
  });

  it('rejects out-of-range local fields', () => {
    const p = { year: 2025, month: 1, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0 };
    for (const bad of [{ month: 13 }, { month: 0 }, { day: 32 }, { hour: 25 }, { minute: 60 }, { second: -1 }]) {
      expect(() => localToUtc({ ...p, ...bad }, 'Europe/Brussels'), JSON.stringify(bad)).toThrow(RangeError);
    }
  });

  it('resolves an ambiguous autumn time to the earlier instant', () => {
    const p = { year: 2025, month: 10, day: 26, hour: 2, minute: 30, second: 0, millisecond: 0 };
    expect(toIso(localToUtc(p, 'Europe/Brussels'))).toBe('2025-10-26T00:30:00.000Z');
  });

  it('handles zones outside CET', () => {
    expect(zonedMidnightUtc('2025-07-01', 'Europe/Helsinki')).toBe(iso('2025-06-30T21:00:00Z'));
    expect(zonedMidnightUtc('2025-01-01', 'Europe/London')).toBe(iso('2025-01-01T00:00:00Z'));
    expect(tzOffsetMs(iso('2025-07-01T00:00:00Z'), 'Europe/Lisbon')).toBe(H);
    expect(localDate(iso('2025-06-30T21:30:00Z'), 'Europe/Helsinki')).toBe('2025-07-01');
    expect(zonedParts(iso('2025-06-30T21:30:00Z'), 'Europe/Helsinki')).toMatchObject({ day: 1, hour: 0, minute: 30 });
  });

  it('formats with the local offset', () => {
    expect(formatInTimeZone(iso('2025-03-30T01:00:00Z'), 'Europe/Brussels')).toBe('2025-03-30T03:00:00+02:00');
    expect(formatInTimeZone(iso('2025-01-01T12:00:00Z'), 'Europe/Lisbon')).toBe('2025-01-01T12:00:00+00:00');
  });

  it('validates time zone names', () => {
    expect(isValidTimeZone('Europe/Prague')).toBe(true);
    expect(isValidTimeZone('Europe/Kyiv')).toBe(true);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
  });
});

describe('calendar arithmetic', () => {
  it('adds a day across DST as a wall-clock day', () => {
    const start = deliveryDay('2025-03-29').start;
    expect(addResolution(start, 'P1D')).toBe(deliveryDay('2025-03-30').start);
    expect(addResolution(deliveryDay('2025-03-30').start, 'P1D')).toBe(deliveryDay('2025-03-31').start);
    expect(addResolution(deliveryDay('2025-10-26').start, 'P1D')).toBe(deliveryDay('2025-10-27').start);
    expect(addResolution(deliveryDay('2025-10-27').start, 'P1D', -1)).toBe(deliveryDay('2025-10-26').start);
  });

  it('adds fixed resolutions as milliseconds', () => {
    expect(addResolution(0, 'PT15M', 4)).toBe(H);
    expect(addResolution(0, 'PT60M', -1)).toBe(-H);
  });

  it('clamps the day of month for months and years', () => {
    const jan31 = zonedMidnightUtc('2025-01-31', 'UTC');
    expect(toIso(addResolution(jan31, 'P1M', 1, 'UTC'))).toBe('2025-02-28T00:00:00.000Z');
    expect(toIso(addResolution(jan31, 'P1M', 2, 'UTC'))).toBe('2025-03-31T00:00:00.000Z');
    const leap = zonedMidnightUtc('2024-02-29', 'UTC');
    expect(toIso(addResolution(leap, 'P1Y', 1, 'UTC'))).toBe('2025-02-28T00:00:00.000Z');
    expect(toIso(addResolution(jan31, 'P1M', -2, 'UTC'))).toBe('2024-11-30T00:00:00.000Z');
  });

  it('rejects a fractional count', () => {
    expect(() => addResolution(0, 'PT15M', 1.5)).toThrow(RangeError);
  });

  it('finds the start of calendar periods', () => {
    const t = iso('2025-10-26T12:00:00Z');
    expect(startOfCalendarPeriod(t, 'P1D')).toBe(deliveryDay('2025-10-26').start);
    expect(toIso(startOfCalendarPeriod(t, 'P1M'))).toBe('2025-09-30T22:00:00.000Z');
    expect(toIso(startOfCalendarPeriod(t, 'P1Y'))).toBe('2024-12-31T23:00:00.000Z');
  });

  it('adds days to ISO dates', () => {
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('2025-01-01', -1)).toBe('2024-12-31');
  });
});

describe('parsing', () => {
  it('parses ISO dates strictly', () => {
    expect(parseIsoDate('2024-02-29')).toEqual({ year: 2024, month: 2, day: 29 });
    expect(() => parseIsoDate('2025-02-29')).toThrow(ParseError);
    expect(() => parseIsoDate('2025-13-01')).toThrow(ParseError);
  });

  it('handles years below 100 without the 1900 offset', () => {
    expect(parseIsoDate('0050-01-01')).toEqual({ year: 50, month: 1, day: 1 });
  });

  it('parses instants with Z or an offset', () => {
    expect(parseInstant('2025-01-01T00:00Z')).toBe(iso('2025-01-01T00:00:00Z'));
    expect(parseInstant('2025-01-01T01:00:00+01:00')).toBe(iso('2025-01-01T00:00:00Z'));
    expect(parseInstant('2024-12-31T19:30:00.5-04:30')).toBe(iso('2025-01-01T00:00:00.500Z'));
  });

  it('rejects instants without an offset or with invalid fields', () => {
    for (const bad of ['2025-01-01T00:00', '2025-02-30T00:00Z', '2025-01-01T24:00Z', '2025-01-01T00:00+25:00', 'soon']) {
      expect(() => parseInstant(bad), bad).toThrow(ParseError);
    }
  });
});
