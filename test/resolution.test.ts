import { describe, expect, it } from 'vitest';
import {
  ParseError,
  RESOLUTIONS,
  compareResolution,
  isCalendarResolution,
  isResolution,
  parseResolution,
  resolutionMs,
} from '../src/core/index.js';

describe('resolution', () => {
  it('parses canonical values and aliases', () => {
    for (const r of RESOLUTIONS) expect(parseResolution(r)).toBe(r);
    expect(parseResolution('PT1H')).toBe('PT60M');
    expect(parseResolution(' pt15m ')).toBe('PT15M');
    expect(parseResolution('PT24H')).toBe('P1D');
    expect(parseResolution('PT60S')).toBe('PT1M');
  });

  it('rejects unknown values', () => {
    expect(() => parseResolution('PT7M')).toThrow(ParseError);
    expect(isResolution('PT1H')).toBe(false);
    expect(isResolution(15)).toBe(false);
  });

  it('knows fixed lengths and calendar resolutions', () => {
    expect(resolutionMs('PT15M')).toBe(900_000);
    expect(resolutionMs('PT1S')).toBe(1_000);
    expect(resolutionMs('P1D')).toBeUndefined();
    expect(isCalendarResolution('P1M')).toBe(true);
    expect(isCalendarResolution('PT60M')).toBe(false);
  });

  it('orders from finest to coarsest', () => {
    expect(compareResolution('PT15M', 'PT60M')).toBeLessThan(0);
    expect(compareResolution('P1Y', 'P1D')).toBeGreaterThan(0);
    expect(compareResolution('PT5M', 'PT5M')).toBe(0);
  });
});
