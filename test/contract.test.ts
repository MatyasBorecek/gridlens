import { describe, expect, it } from 'vitest';
import { ConfigError, NoDataError } from '../src/core/errors.js';
import { METRIC_IDS, getMetric } from '../src/core/metrics.js';
import type { Series } from '../src/core/series.js';
import { checkQuery, requireData } from '../src/sources/common.js';
import { createDefaultRegistry } from '../src/sources/default.js';
import type { Capability, FetchContext, SeriesQuery, SourceAdapter } from '../src/sources/types.js';
import { HOUR, OPEN_LICENCE } from './helpers/fake-adapter.js';

/** The adapter contract of design §5.1, checked for every registered adapter. */

const START = Date.UTC(2025, 5, 1);
const END = START + 24 * HOUR;

function noNetwork(): { ctx: FetchContext; requests: string[] } {
  const requests: string[] = [];
  const ctx: FetchContext = {
    env: {},
    http: {
      request: async (req) => {
        requests.push(req.url);
        throw new Error('no network in tests');
      },
    },
  };
  return { ctx, requests };
}

function goodQuery(adapter: SourceAdapter, directional: boolean): SeriesQuery | undefined {
  const cap = adapter.capabilities().find((c) => getMetric(c.metric).directional === directional);
  if (cap === undefined) return undefined;
  const area = cap.areas[0] as string;
  const areaTo = area === 'DE-LU' ? 'FR' : 'DE-LU';
  return { metric: cap.metric, area, ...(directional ? { areaTo } : {}), start: START, end: END };
}

const adapters = createDefaultRegistry().list();

describe.each(adapters.map((a) => [a.id, a] as const))('adapter contract: %s', (_id, adapter) => {
  const plain = goodQuery(adapter, false) as SeriesQuery;

  const unusable: [string, SeriesQuery | undefined][] = [
    ['an unknown area', { ...plain, area: 'XX' }],
    ['an empty period', { ...plain, end: plain.start }],
    ['a reversed period', { ...plain, start: plain.end, end: plain.start }],
    ['areaTo on a metric that is not directional', { ...plain, areaTo: 'DE-LU' }],
    ['psrType on a metric not split by production type', { ...plain, metric: 'price.dayAhead', psrType: 'B16' }],
    ['a malformed psrType', { ...plain, metric: 'generation.actual', psrType: 'solar' }],
  ];
  const published = new Set(adapter.capabilities().map((c) => c.metric));
  const unpublished = METRIC_IDS.find((m) => !published.has(m) && !getMetric(m).directional);
  if (unpublished !== undefined) {
    unusable.push(['a metric the source does not publish', { ...plain, metric: unpublished }]);
  }
  const directional = goodQuery(adapter, true);
  if (directional !== undefined) {
    unusable.push(['an unknown areaTo', { ...directional, areaTo: 'XX' }]);
    unusable.push(['a directional metric without areaTo', { ...directional, areaTo: undefined } as SeriesQuery]);
  }

  it.each(unusable)('throws ConfigError for %s, before credentials and without a request', async (_what, query) => {
    const { ctx, requests } = noNetwork();
    const err = await adapter.fetch(query as SeriesQuery, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    // Validation comes first: the message is about the query, not a missing key.
    const keyEnv = adapter.descriptor.keyEnv;
    if (keyEnv !== undefined) expect((err as Error).message).not.toContain(keyEnv);
    expect(requests).toEqual([]);
  });

  it('describes itself with a descriptor whose id matches', () => {
    expect(adapter.descriptor.id).toBe(adapter.id);
  });
});

describe('checkQuery', () => {
  const caps: Capability[] = [{ metric: 'flow.physical', areas: ['CZ'], resolutions: ['PT60M'] }];
  const query: SeriesQuery = { metric: 'flow.physical', area: 'CZ', areaTo: 'DE-LU', start: START, end: END };

  it('accepts an exact zone code as areaTo and rejects other spellings, like validateSeries', () => {
    expect(() => checkQuery('x', caps, query)).not.toThrow();
    expect(() => checkQuery('x', caps, { ...query, areaTo: 'de-lu' })).toThrow(ConfigError);
    expect(() => checkQuery('x', caps, { ...query, areaTo: 'XX' })).toThrow(ConfigError);
  });
});

describe('requireData', () => {
  const s = (over: Partial<Series>): Series => ({
    source: 'entsoe',
    metric: 'generation.actual',
    area: 'CZ',
    unit: 'MW',
    resolution: 'PT60M',
    licence: OPEN_LICENCE,
    points: [{ t: START, v: 1 }],
    ...over,
  });
  const query: SeriesQuery = { metric: 'generation.actual', area: 'CZ', start: START, end: END };

  it('treats no series and all-null series alike as no data', () => {
    expect(() => requireData([], 'entsoe', query)).toThrow(NoDataError);
    expect(() => requireData([s({ points: [{ t: START, v: null }] })], 'entsoe', query)).toThrow(NoDataError);
  });

  it('keeps all-null series next to series with data, sorted by compareSeries', () => {
    const out = requireData(
      [
        s({ psrType: 'B19', resolution: 'PT15M' }),
        s({ psrType: 'B16', points: [{ t: START, v: null }] }),
        s({ psrType: 'B19' }),
        s({}),
      ],
      'entsoe',
      query,
    );
    const order = out.map((x) => `${x.psrType ?? '-'} ${x.resolution}`);
    expect(order).toEqual(['- PT60M', 'B16 PT60M', 'B19 PT60M', 'B19 PT15M']);
  });
});
