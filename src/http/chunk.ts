import { addResolution, type Interval } from '../core/time.js';

/** Maximum span of one chunk: milliseconds, or a calendar day, month or year counted in UTC. */
export type MaxSpan = number | 'P1D' | 'P1M' | 'P1Y';

/**
 * Splits `[start, end)` into consecutive half-open chunks no longer than `maxSpan`. Calendar spans step in UTC and are
 * counted from `start`, with the day of month clamped (P1M chunks from 31 Jan end on 28 Feb, then 31 Mar).
 * `start == end` gives no chunk; `start > end` throws.
 */
export function chunkPeriod(start: number, end: number, maxSpan: MaxSpan): Interval[] {
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new RangeError('start and end must be finite');
  if (start > end) throw new RangeError(`start ${start} is after end ${end}`);
  if (typeof maxSpan === 'number' && !(maxSpan > 0 && Number.isFinite(maxSpan))) {
    throw new RangeError(`maxSpan must be a positive number of milliseconds, got ${maxSpan}`);
  }
  const chunks: Interval[] = [];
  let cursor = start;
  let n = 1;
  while (cursor < end) {
    // Calendar steps count from `start`, so month chunks starting on the 31st do not drift to the 28th.
    const next = typeof maxSpan === 'number' ? cursor + maxSpan : addResolution(start, maxSpan, n, 'UTC');
    const chunkEnd = Math.min(next, end);
    chunks.push({ start: cursor, end: chunkEnd });
    cursor = chunkEnd;
    n += 1;
  }
  return chunks;
}
