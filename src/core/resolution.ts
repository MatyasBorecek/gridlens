import { ParseError } from './errors.js';

/**
 * Closed set of resolutions (design §4.1), ordered from the finest to the coarsest. ISO 8601 durations as the
 * sources publish them; an hour is written `PT60M` because ENTSO-E writes it that way.
 */
export const RESOLUTIONS = ['PT1S', 'PT10S', 'PT1M', 'PT3M', 'PT5M', 'PT15M', 'PT30M', 'PT60M', 'P1D', 'P1M', 'P1Y'] as const;

export type Resolution = (typeof RESOLUTIONS)[number];

/** Calendar resolutions: their length depends on the calendar and the time zone (DST days, months, leap years). */
export type CalendarResolution = 'P1D' | 'P1M' | 'P1Y';

const FIXED_MS: Readonly<Record<Exclude<Resolution, CalendarResolution>, number>> = {
  PT1S: 1_000,
  PT10S: 10_000,
  PT1M: 60_000,
  PT3M: 180_000,
  PT5M: 300_000,
  PT15M: 900_000,
  PT30M: 1_800_000,
  PT60M: 3_600_000,
};

/** Other spellings of the same durations that sources use. */
const ALIASES: Readonly<Record<string, Resolution>> = {
  PT1H: 'PT60M',
  PT60S: 'PT1M',
  PT24H: 'P1D',
};

export function isResolution(value: unknown): value is Resolution {
  return typeof value === 'string' && (RESOLUTIONS as readonly string[]).includes(value);
}

/** Parses a resolution, accepting the aliases `PT1H`, `PT60S` and `PT24H`. Throws `ParseError` for anything else. */
export function parseResolution(value: string): Resolution {
  const normalised = value.trim().toUpperCase();
  if (isResolution(normalised)) return normalised;
  const alias = ALIASES[normalised];
  if (alias !== undefined) return alias;
  throw new ParseError(`Unsupported resolution "${value}". Expected one of ${RESOLUTIONS.join(', ')}.`);
}

export function isCalendarResolution(r: Resolution): r is CalendarResolution {
  return r === 'P1D' || r === 'P1M' || r === 'P1Y';
}

/** Length in milliseconds of a fixed resolution; `undefined` for calendar resolutions, which have no fixed length. */
export function resolutionMs(r: Resolution): number | undefined {
  return isCalendarResolution(r) ? undefined : FIXED_MS[r];
}

/** Negative when `a` is finer than `b`, zero when equal, positive when coarser. */
export function compareResolution(a: Resolution, b: Resolution): number {
  return RESOLUTIONS.indexOf(a) - RESOLUTIONS.indexOf(b);
}
