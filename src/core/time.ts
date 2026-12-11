import { ParseError } from './errors.js';
import { isCalendarResolution, resolutionMs, type Resolution } from './resolution.js';

/**
 * Time helpers (design §4.1). Instants are UTC epoch milliseconds. Local time is computed with `Intl.DateTimeFormat`
 * and IANA zone names, without a date library.
 */

/** Time zone of the delivery day: CET/CEST, as used by the European day-ahead market. */
export const DELIVERY_TIME_ZONE = 'Europe/Brussels';

/** One hour in milliseconds: a fixed UTC span, not a wall-clock hour. */
export const HOUR_MS = 3_600_000;

/** 24 hours in milliseconds. A delivery day is 23, 24 or 25 hours long; use `deliveryDay` for one. */
export const DAY_MS = 86_400_000;

/** Half-open interval `[start, end)` of UTC epoch milliseconds. */
export interface Interval {
  start: number;
  end: number;
}

/** A delivery day: its ISO date and its UTC interval (23, 24 or 25 hours long). */
export interface DeliveryDay extends Interval {
  date: string;
}

/** Wall-clock parts of an instant in a time zone. `month` is 1-12. */
export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  millisecond: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (f === undefined) {
    try {
      f = new Intl.DateTimeFormat('en-US', {
        timeZone,
        hourCycle: 'h23',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch (cause) {
      throw new RangeError(`Unknown time zone "${timeZone}"`, { cause });
    }
    formatters.set(timeZone, f);
  }
  return f;
}

/** True when the runtime knows the IANA time zone. */
export function isValidTimeZone(timeZone: string): boolean {
  try {
    formatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

function assertInstant(t: number): void {
  if (!Number.isFinite(t)) throw new RangeError(`Invalid instant: ${t}`);
}

/** Wall-clock parts of instant `t` in `timeZone`. */
export function zonedParts(t: number, timeZone: string): ZonedParts {
  assertInstant(t);
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(t))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return {
    year: parts['year'] ?? NaN,
    month: parts['month'] ?? NaN,
    day: parts['day'] ?? NaN,
    hour: parts['hour'] ?? NaN,
    minute: parts['minute'] ?? NaN,
    second: parts['second'] ?? NaN,
    millisecond: ((t % 1000) + 1000) % 1000,
  };
}

function partsToEpoch(p: ZonedParts): number {
  const d = new Date(0);
  d.setUTCFullYear(p.year, p.month - 1, p.day);
  d.setUTCHours(p.hour, p.minute, p.second, p.millisecond);
  return d.getTime();
}

/** Offset of `timeZone` from UTC at instant `t`, in milliseconds (CET = +3 600 000). */
export function tzOffsetMs(t: number, timeZone: string): number {
  return partsToEpoch(zonedParts(t, timeZone)) - t;
}

/**
 * The UTC instant of a wall-clock time in `timeZone`. A wall-clock time that falls into the spring DST gap does not
 * exist; it is mapped forward by the length of the gap (02:30 CET on the spring day becomes 03:30 CEST). An
 * ambiguous one in the autumn overlap resolves to the earlier instant (summer time).
 */
export function localToUtc(parts: ZonedParts, timeZone: string): number {
  const { month, day, hour, minute, second, millisecond } = parts;
  const inRange = (v: number, max: number): boolean => Number.isInteger(v) && v >= 0 && v <= max;
  if (!inRange(month - 1, 11) || !inRange(day - 1, 30) || !inRange(hour, 23) || !inRange(minute, 59) ||
      !inRange(second, 59) || !inRange(millisecond, 999)) {
    throw new RangeError(`Invalid local date-time ${JSON.stringify(parts)}`);
  }
  const local = partsToEpoch(parts);
  if (!Number.isFinite(local)) throw new RangeError('Invalid local date-time');
  // Offset before the local time (earlier offset) and after it; try both and keep a candidate that round-trips.
  const before = tzOffsetMs(local - DAY_MS, timeZone);
  const after = tzOffsetMs(local + DAY_MS, timeZone);
  const candidates = before === after ? [local - before] : [local - before, local - after].sort((a, b) => a - b);
  for (const c of candidates) {
    if (partsToEpoch(zonedParts(c, timeZone)) === local) return c;
  }
  // In the gap: neither candidate shows this wall-clock time. Use the offset in force before the gap.
  return local - before;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Parses `YYYY-MM-DD` strictly (no rollover: 2025-02-30 is rejected). */
export function parseIsoDate(date: string): { year: number; month: number; day: number } {
  const m = ISO_DATE.exec(date);
  if (m === null) throw new ParseError(`Invalid date "${date}", expected YYYY-MM-DD`);
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day); // unlike Date.UTC, keeps years 0000-0099 as they are
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new ParseError(`Invalid date "${date}"`);
  }
  return { year, month, day };
}

function pad(n: number, width = 2): string {
  return String(n).padStart(width, '0');
}

function formatIsoDate(year: number, month: number, day: number): string {
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}`;
}

/** Adds `days` calendar days to an ISO date. */
export function addDays(date: string, days: number): string {
  if (!Number.isInteger(days)) throw new RangeError(`days must be an integer, got ${days}`);
  const { year, month, day } = parseIsoDate(date);
  const d = new Date(Date.UTC(year, month - 1, day + days));
  return formatIsoDate(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
}

/** UTC instant of local midnight at the start of `date` in `timeZone`. */
export function zonedMidnightUtc(date: string, timeZone: string): number {
  const { year, month, day } = parseIsoDate(date);
  return localToUtc({ year, month, day, hour: 0, minute: 0, second: 0, millisecond: 0 }, timeZone);
}

/** The local calendar date (`YYYY-MM-DD`) of instant `t` in `timeZone`. */
export function localDate(t: number, timeZone: string): string {
  const p = zonedParts(t, timeZone);
  return formatIsoDate(p.year, p.month, p.day);
}

/**
 * The delivery day as a UTC interval. Accepts an ISO date or an instant inside the day. The spring DST day is
 * 23 hours long and the autumn one 25 hours.
 */
export function deliveryDay(day: string | number): DeliveryDay {
  const date = typeof day === 'number' ? localDate(day, DELIVERY_TIME_ZONE) : formatIsoDateStrict(day);
  return {
    date,
    start: zonedMidnightUtc(date, DELIVERY_TIME_ZONE),
    end: zonedMidnightUtc(addDays(date, 1), DELIVERY_TIME_ZONE),
  };
}

function formatIsoDateStrict(date: string): string {
  const { year, month, day } = parseIsoDate(date);
  return formatIsoDate(year, month, day);
}

/** The delivery day that contains instant `t`. */
export function deliveryDayOf(t: number): DeliveryDay {
  return deliveryDay(t);
}

/**
 * Number of periods of `resolution` in a delivery day: 92, 96 or 100 quarter-hours; 23, 24 or 25 hours; 1 for
 * `P1D`. `P1M` and `P1Y` are longer than a day and throw a `RangeError`.
 */
export function periodsInDeliveryDay(date: string, resolution: Resolution): number {
  if (resolution === 'P1D') return 1;
  const ms = resolutionMs(resolution);
  if (ms === undefined) throw new RangeError(`Resolution ${resolution} is longer than a delivery day`);
  const { start, end } = deliveryDay(date);
  return (end - start) / ms;
}

function daysInMonth(year: number, month: number): number {
  const d = new Date(0);
  d.setUTCFullYear(year, month, 0);
  return d.getUTCDate();
}

/**
 * Adds `n` periods of `resolution` to instant `t`. Fixed resolutions add milliseconds. Calendar resolutions move the
 * wall clock in `timeZone` (by default the delivery-day zone), so one `P1D` from local midnight lands on the next
 * local midnight even across a DST change. Months and years clamp the day of month (31 Jan + P1M = end of February).
 */
export function addResolution(t: number, resolution: Resolution, n = 1, timeZone = DELIVERY_TIME_ZONE): number {
  assertInstant(t);
  if (!Number.isInteger(n)) throw new RangeError(`n must be an integer, got ${n}`);
  if (!isCalendarResolution(resolution)) return t + (resolutionMs(resolution) ?? 0) * n;
  const p = zonedParts(t, timeZone);
  if (resolution === 'P1D') {
    const d = new Date(0);
    d.setUTCFullYear(p.year, p.month - 1, p.day + n);
    return localToUtc({ ...p, year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() }, timeZone);
  }
  // Months and years keep the day of month, clamped to the target month's length (31 Jan + P1M = 28 or 29 Feb).
  const monthIndex = p.year * 12 + (p.month - 1) + (resolution === 'P1M' ? n : 12 * n);
  const year = Math.floor(monthIndex / 12);
  const month = monthIndex - year * 12 + 1;
  const day = Math.min(p.day, daysInMonth(year, month));
  return localToUtc({ ...p, year, month, day }, timeZone);
}

/**
 * Start of the calendar period of `resolution` that contains `t`, in `timeZone`: local midnight for `P1D`, the first
 * of the month for `P1M`, 1 January for `P1Y`.
 */
export function startOfCalendarPeriod(t: number, resolution: 'P1D' | 'P1M' | 'P1Y', timeZone = DELIVERY_TIME_ZONE): number {
  const p = zonedParts(t, timeZone);
  return localToUtc(
    {
      year: p.year,
      month: resolution === 'P1Y' ? 1 : p.month,
      day: resolution === 'P1D' ? p.day : 1,
      hour: 0,
      minute: 0,
      second: 0,
      millisecond: 0,
    },
    timeZone,
  );
}

/** ISO 8601 in UTC, e.g. `2025-03-30T01:00:00.000Z`. */
export function toIso(t: number): string {
  assertInstant(t);
  return new Date(t).toISOString();
}

/** ISO 8601 with the local offset of `timeZone`, e.g. `2025-03-30T03:00:00+02:00`. */
export function formatInTimeZone(t: number, timeZone: string): string {
  const p = zonedParts(t, timeZone);
  const offsetMin = Math.round(tzOffsetMs(t, timeZone) / 60_000);
  const sign = offsetMin < 0 ? '-' : '+';
  const abs = Math.abs(offsetMin);
  return (
    `${formatIsoDate(p.year, p.month, p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Parses an ISO 8601 instant strictly. An explicit offset (`Z` or `+01:00`) is required, because a time without one
 * is ambiguous. Throws `ParseError`.
 */
export function parseInstant(value: string): number {
  const m = ISO_INSTANT.exec(value);
  if (m === null) throw new ParseError(`Invalid instant "${value}", expected ISO 8601 with Z or an offset`);
  const [, y, mo, d, h, mi, s = '0', frac = '0', zone = 'Z'] = m;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(s);
  parseIsoDate(`${y}-${mo}-${d}`);
  if (hour > 23 || minute > 59 || second > 59) throw new ParseError(`Invalid instant "${value}"`);
  let offsetMin = 0;
  if (zone !== 'Z') {
    const oh = Number(zone.slice(1, 3));
    const om = Number(zone.slice(4, 6));
    if (oh > 23 || om > 59) throw new ParseError(`Invalid offset in "${value}"`);
    offsetMin = (zone.startsWith('-') ? -1 : 1) * (oh * 60 + om);
  }
  const ms = Number(frac.padEnd(3, '0'));
  return partsToEpoch({ year, month, day, hour, minute, second, millisecond: ms }) - offsetMin * 60_000;
}
