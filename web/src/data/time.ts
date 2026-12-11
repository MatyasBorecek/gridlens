/**
 * Display-side time handling. Data stays in UTC epoch milliseconds; this module turns it into local wall-clock text
 * and CET delivery days (Europe/Brussels) for the screen only. DST days are 23 or 25 hours long and are never
 * assumed to have 24 hours.
 */
import {
  DELIVERY_TIME_ZONE,
  addDays,
  deliveryDay,
  deliveryDayOf,
  tzOffsetMs,
  zonedMidnightUtc,
  zonedParts,
  type Interval,
} from '../../../src/core/time.js';

export { DELIVERY_TIME_ZONE };

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/** How the dashboard shows times: the zone's own local time, CET (the delivery-day zone) or UTC. */
export type TimeZoneMode = 'local' | 'cet' | 'utc';

export function resolveTimeZone(mode: TimeZoneMode, zoneTimeZone: string | undefined): string {
  if (mode === 'utc') return 'UTC';
  if (mode === 'cet') return DELIVERY_TIME_ZONE;
  return zoneTimeZone ?? DELIVERY_TIME_ZONE;
}

/** Delivery days (ISO dates, CET) from the one holding `first` to the one holding `last`, both included. */
export function deliveryDaysBetween(first: number, last: number): string[] {
  if (!(last >= first)) return [];
  const end = deliveryDayOf(last).date;
  const days: string[] = [];
  for (let d = deliveryDayOf(first).date; d <= end; d = addDays(d, 1)) {
    days.push(d);
    if (days.length > 20_000) break;
  }
  return days;
}

/** UTC interval of the delivery days `from`..`to`, both included. */
export function periodInterval(from: string, to: string): Interval {
  const a = from <= to ? from : to;
  const b = from <= to ? to : from;
  return { start: deliveryDay(a).start, end: deliveryDay(b).end };
}

/** Hours in a delivery day: 23 on the spring DST day, 25 on the autumn one, else 24. */
export function deliveryDayHours(date: string): number {
  const { start, end } = deliveryDay(date);
  return Math.round((end - start) / HOUR_MS);
}

/** Offset text such as `UTC+1` or `UTC+5:30`; plain `UTC` for zero. */
export function offsetLabel(t: number, timeZone: string): string {
  const min = Math.round(tzOffsetMs(t, timeZone) / 60_000);
  if (min === 0) return 'UTC';
  const abs = Math.abs(min);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `UTC${min < 0 ? '-' : '+'}${h}${m ? `:${String(m).padStart(2, '0')}` : ''}`;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function fmt(timeZone: string, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const id = `${timeZone}|${JSON.stringify(options)}`;
  let f = formatters.get(id);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone, ...options });
    formatters.set(id, f);
  }
  return f;
}

const pad = (n: number): string => String(n).padStart(2, '0');

/** `14:15` in `timeZone`. */
export function formatClock(t: number, timeZone: string): string {
  const p = zonedParts(t, timeZone);
  return `${pad(p.hour)}:${pad(p.minute)}`;
}

/** `Sun 26 Oct` in `timeZone`. */
export function formatDay(t: number, timeZone: string): string {
  return fmt(timeZone, { weekday: 'short', day: 'numeric', month: 'short' }).format(t);
}

/** `Sun 26 Oct 2025, 02:00 UTC+1`: the full time of a period start, with its offset, for tooltips. */
export function formatDateTime(t: number, timeZone: string): string {
  return `${fmt(timeZone, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).format(t)}, ${formatClock(t, timeZone)} ${offsetLabel(t, timeZone)}`;
}

/** Label of a delivery day: `Sun 26 Oct 2025`, plus the hour count on DST days. */
export function formatDeliveryDay(date: string, withYear = true): string {
  const { start } = deliveryDay(date);
  const text = fmt(DELIVERY_TIME_ZONE, withYear ? { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' } : { weekday: 'short', day: 'numeric', month: 'short' }).format(start);
  const hours = deliveryDayHours(date);
  return hours === 24 ? text : `${text} (${hours} h)`;
}

const TICK_STEPS_H = [1, 2, 3, 6, 12] as const;
const TICK_STEPS_D = [1, 2, 7, 14, 28] as const;

export interface AxisTick {
  t: number;
  label: string;
  /** A local midnight: labelled with the date. */
  major: boolean;
}

/**
 * Ticks for a time axis from `start` to `end`, aligned to wall-clock hours or midnights in `timeZone`, at most
 * `maxTicks` of them. On the autumn DST day an hourly axis shows 02:00 twice, as the clock does.
 */
export function axisTicks(start: number, end: number, timeZone: string, maxTicks = 8): AxisTick[] {
  if (!(end > start) || maxTicks < 2) return [];
  const spanH = (end - start) / HOUR_MS;
  const stepH = TICK_STEPS_H.find((s) => spanH / s <= maxTicks);
  const ticks: AxisTick[] = [];
  if (stepH !== undefined) {
    for (let t = Math.ceil(start / HOUR_MS) * HOUR_MS; t <= end; t += HOUR_MS) {
      const p = zonedParts(t, timeZone);
      if (p.minute !== 0 || p.hour % stepH !== 0) continue;
      const major = p.hour === 0;
      ticks.push({ t, major, label: major ? formatDay(t, timeZone) : formatClock(t, timeZone) });
    }
    return ticks;
  }
  const spanD = spanH / 24;
  const stepD = TICK_STEPS_D.find((s) => spanD / s <= maxTicks) ?? Math.ceil(spanD / maxTicks);
  // Count days from a fixed epoch date so the ticks do not jump while the window moves.
  let date = localDateOf(start, timeZone);
  const epochDays = Math.round(Date.parse(`${date}T00:00:00Z`) / DAY_MS);
  date = addDays(date, (stepD - (epochDays % stepD)) % stepD);
  for (let i = 0; i < 1000; i++) {
    const t = zonedMidnightUtc(date, timeZone);
    if (t > end) break;
    if (t >= start) ticks.push({ t, major: true, label: formatDay(t, timeZone) });
    date = addDays(date, stepD);
  }
  return ticks;
}

function localDateOf(t: number, timeZone: string): string {
  const p = zonedParts(t, timeZone);
  return `${p.year}-${pad(p.month)}-${pad(p.day)}`;
}

/**
 * Local CET clock hour (0-23) of a period start: the column of the price heat map. On the autumn DST day two
 * periods map to hour 2; on the spring day hour 2 never occurs.
 */
export function cetHour(t: number): number {
  return zonedParts(t, DELIVERY_TIME_ZONE).hour;
}
