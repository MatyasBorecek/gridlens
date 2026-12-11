import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ConfigError, HttpError, NoDataError, ParseError, RateLimitError } from '../src/core/index.js';
import { getZone, isSyncArea } from '../src/core/zones.js';
import { HttpClient, type FetchLike, type Sleep } from '../src/http/index.js';
import {
  EnergyChartsAdapter,
  EnerginetAdapter,
  FingridAdapter,
  NesoAdapter,
  OdreAdapter,
  createDefaultRegistry,
  type FetchContext,
  type SeriesQuery,
} from '../src/sources/index.js';
import { neighbourZone, priceLicence } from '../src/sources/energy-charts/index.js';
import { ENERGINET_PRICE_LICENCE, parseUtcColumn } from '../src/sources/energinet/index.js';
import { frequencyChunks, parseUtc, settlementPeriodStart, sqlInstant } from '../src/sources/neso/index.js';

// ---------------------------------------------------------------------------------------------------------------
// Fake HTTP: a router from request URL to response, on a clock that only moves when the client sleeps.

type Handler = (url: URL, init: RequestInit) => Response | Promise<Response>;

function fixture(path: string): string {
  return readFileSync(new URL(`./fixtures/${path}`, import.meta.url), 'utf8');
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function setup(handler: Handler, env: Record<string, string> = {}) {
  const state = { now: 1_000_000 };
  const sleep: Sleep = async (ms) => {
    state.now += ms;
  };
  const calls: { url: URL; init: RequestInit }[] = [];
  const fetch: FetchLike = async (input, init) => {
    const url = new URL(input);
    calls.push({ url, init });
    return handler(url, init);
  };
  const http = new HttpClient({ fetch, now: () => state.now, sleep, random: () => 0.5 });
  const ctx: FetchContext = { http, env };
  return { ctx, calls };
}

const utc = (iso: string): number => Date.parse(iso);
const q = (metric: SeriesQuery['metric'], area: string, start: string, end: string, extra: Partial<SeriesQuery> = {}): SeriesQuery => ({
  metric,
  area,
  start: utc(start),
  end: utc(end),
  ...extra,
});
const nationalAdapters = () => createDefaultRegistry().list().filter((a) => a.id !== 'entsoe');
const times = (s: { points: { t: number }[] }): string[] => s.points.map((p) => new Date(p.t).toISOString());
const values = (s: { points: { v: number | null }[] }): (number | null)[] => s.points.map((p) => p.v);

// ---------------------------------------------------------------------------------------------------------------

describe('national adapters', () => {
  it('registers five adapters, each with a client-side rate limit in its descriptor', () => {
    const adapters = nationalAdapters();
    expect(adapters.map((a) => a.id)).toEqual(['energinet', 'energy-charts', 'fingrid', 'neso', 'odre']);
    for (const a of adapters) {
      expect(a.descriptor.id).toBe(a.id);
      expect(a.descriptor.rateLimit.requests, a.id).toBeGreaterThan(0);
    }
  });

  it('declares only areas that exist: zones of the registry, or synchronous areas for frequency', () => {
    for (const adapter of nationalAdapters()) {
      for (const cap of adapter.capabilities()) {
        for (const area of cap.areas) {
          const known = cap.metric === 'frequency' ? isSyncArea(area) : getZone(area) !== undefined;
          expect(known, `${adapter.id} ${cap.metric} ${area}`).toBe(true);
        }
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('EnergyChartsAdapter', () => {
  const adapter = new EnergyChartsAdapter();
  const DAY = '2026-12-09T23:00:00Z';
  const HOUR_LATER = '2026-12-10T00:00:00Z';

  it('maps Load of /public_power to load.actual and asks with unix seconds, an inclusive end and one hour more', async () => {
    const { ctx, calls } = setup(() => json(fixture('energy-charts/public_power_de.json')));
    const [series, ...rest] = await adapter.fetch(q('load.actual', 'DE-LU', DAY, HOUR_LATER), ctx);
    expect(rest).toHaveLength(0);
    expect(series).toMatchObject({ source: 'energy-charts', metric: 'load.actual', area: 'DE-LU', unit: 'MW', resolution: 'PT15M' });
    expect(series?.licence).toMatchObject({ id: 'CC-BY-4.0', redistributable: true });
    expect(values(series!)).toEqual([53864.9, 53203.5, 52369.5, 51988.1]);
    expect(times(series!)[0]).toBe('2026-12-09T23:00:00.000Z');
    const url = calls[0]!.url;
    expect(url.pathname).toBe('/public_power');
    expect(url.searchParams.get('country')).toBe('de');
    expect(url.searchParams.get('start')).toBe(String(utc(DAY) / 1000));
    // One hour past the query end, so the last value's resolution is known; the extra points are dropped again.
    expect(url.searchParams.get('end')).toBe(String(utc(HOUR_LATER) / 1000 + 3600 - 1));
  });

  it('classifies a one-hour query of hourly prices as PT60M thanks to the look-ahead (synthetic)', async () => {
    const body = { unix_seconds: [utc(DAY) / 1000, utc(HOUR_LATER) / 1000], price: [80, 90], unit: 'EUR / MWh', license_info: 'CC BY 4.0' };
    const { ctx } = setup(() => json(body));
    const series = await adapter.fetch(q('price.dayAhead', 'DE-LU', DAY, HOUR_LATER), ctx);
    expect(series.map((s) => s.resolution)).toEqual(['PT60M']);
    expect(values(series[0]!)).toEqual([80]);
  });

  it('puts the 404 reason into the NoDataError and rejects an unknown psrType before any request', async () => {
    const missing = setup(() => json({ detail: 'No data for this date range' }, 404));
    await expect(adapter.fetch(q('load.actual', 'DE-LU', DAY, HOUR_LATER), missing.ctx)).rejects.toThrow(/No data for this date range/);
    const none = setup(() => json({}));
    await expect(adapter.fetch(q('generation.actual', 'DE-LU', DAY, HOUR_LATER, { psrType: 'B99' }), none.ctx)).rejects.toThrow(ConfigError);
    expect(none.calls).toHaveLength(0);
  });

  it('maps production types to psrTypes and skips consumption and shares', async () => {
    const { ctx } = setup(() => json(fixture('energy-charts/public_power_de.json')));
    const series = await adapter.fetch(q('generation.actual', 'DE-LU', DAY, HOUR_LATER), ctx);
    expect(series.map((s) => s.psrType)).toEqual(['B01', 'B16', 'B18', 'B19']);
    const one = await adapter.fetch(q('generation.actual', 'DE-LU', DAY, HOUR_LATER, { psrType: 'B19' }), ctx);
    expect(one).toHaveLength(1);
    expect(values(one[0]!)).toEqual([28944.4, 28825.3, 28817.9, 29134.1]);
  });

  it('takes the licence of a price series from license_info: CC BY for DE-LU', async () => {
    const { ctx } = setup(() => json(fixture('energy-charts/price_de_lu.json')));
    const [series] = await adapter.fetch(q('price.dayAhead', 'DE-LU', DAY, HOUR_LATER), ctx);
    expect(series).toMatchObject({ unit: 'EUR/MWh', resolution: 'PT15M' });
    expect(series?.licence).toMatchObject({ id: 'CC-BY-4.0', redistributable: true });
    expect(values(series!)).toEqual([193.56, 182.98, 176.15, 167.46]);
  });

  it('marks a price series restricted when license_info is not CC BY (synthetic ES fixture)', async () => {
    const { ctx, calls } = setup(() => json(fixture('energy-charts/price_es_synthetic.json')));
    const [series] = await adapter.fetch(q('price.dayAhead', 'ES', DAY, HOUR_LATER), ctx);
    expect(series?.licence).toMatchObject({ id: 'RESTRICTED', redistributable: false });
    expect(series?.licence.attribution).toContain('private and internal use only');
    expect(calls[0]!.url.searchParams.get('bzn')).toBe('ES');
  });

  it('applies the most restrictive licence when chunks disagree', async () => {
    const start = utc('2026-10-01T00:00:00Z');
    const { ctx, calls } = setup((url) => {
      const s = Number(url.searchParams.get('start'));
      const first = s === start / 1000;
      return json({
        license_info: first ? 'CC BY 4.0 (creativecommons.org/licenses/by/4.0)' : 'private and internal use only',
        unix_seconds: [s],
        price: [first ? 10 : 20],
        unit: 'EUR / MWh',
      });
    });
    const series = await adapter.fetch(q('price.dayAhead', 'DE-LU', '2026-10-01T00:00:00Z', '2026-11-10T00:00:00Z'), ctx);
    expect(calls).toHaveLength(2);
    expect(series.every((s) => s.licence.redistributable === false)).toBe(true);
  });

  it('maps Italian zones to Energy-Charts names', async () => {
    const { ctx, calls } = setup(() => json(fixture('energy-charts/price_es_synthetic.json')));
    await adapter.fetch(q('price.dayAhead', 'IT-NORD', DAY, HOUR_LATER), ctx);
    expect(calls[0]!.url.searchParams.get('bzn')).toBe('IT-North');
  });

  it('splits a PT60M -> PT15M change into two series', async () => {
    const t = (iso: string) => utc(iso) / 1000;
    const body = {
      license_info: 'CC BY 4.0',
      unit: 'EUR / MWh',
      unix_seconds: ['20:00', '21:00', '22:00', '22:15', '22:30', '22:45'].map((h) => t(`2025-09-30T${h}:00Z`)),
      price: [1, 2, 3, 4, 5, 6],
    };
    const { ctx } = setup(() => json(body));
    const series = await adapter.fetch(q('price.dayAhead', 'DE-LU', '2025-09-30T20:00:00Z', '2025-09-30T23:00:00Z'), ctx);
    expect(series.map((s) => s.resolution)).toEqual(['PT60M', 'PT15M']);
    expect(values(series[0]!)).toEqual([1, 2]);
    expect(values(series[1]!)).toEqual([3, 4, 5, 6]);
  });

  it('turns cross-border physical flows (GW, + = import) into MW from area to areaTo', async () => {
    const { ctx, calls } = setup(() => json(fixture('energy-charts/cbpf_de.json')));
    const [fr] = await adapter.fetch(q('flow.physical', 'DE-LU', DAY, HOUR_LATER, { areaTo: 'FR' }), ctx);
    expect(fr).toMatchObject({ areaTo: 'FR', unit: 'MW' });
    expect(values(fr!)).toEqual([475, 288, 279, 116]);
    expect(calls[0]!.url.pathname).toBe('/cbpf');
  });

  it('does not guess a zone for a neighbour country with several zones', async () => {
    expect(neighbourZone('DE-LU', 'Denmark')).toBeUndefined();
    expect(neighbourZone('DE-LU', 'Netherlands')).toBe('NL');
    const { ctx } = setup(() => json(fixture('energy-charts/cbpf_de.json')));
    await expect(adapter.fetch(q('flow.physical', 'DE-LU', DAY, HOUR_LATER, { areaTo: 'DK1' }), ctx)).rejects.toThrow(NoDataError);
  });

  it('reads 1-second CE frequency', async () => {
    const { ctx, calls } = setup(() => json(fixture('energy-charts/frequency.json')));
    const [series] = await adapter.fetch(q('frequency', 'CE', '2026-12-10T00:00:00Z', '2026-12-10T00:00:06Z'), ctx);
    expect(series).toMatchObject({ area: 'CE', unit: 'Hz', resolution: 'PT1S' });
    expect(series?.points).toHaveLength(6);
    expect(calls[0]!.url.searchParams.get('region')).toBe('DE-Freiburg');
  });

  it('treats 404 as no data', async () => {
    const { ctx } = setup(() => json({ detail: 'No data for request' }, 404));
    await expect(adapter.fetch(q('load.actual', 'DE-LU', DAY, HOUR_LATER), ctx)).rejects.toThrow(NoDataError);
  });

  it('passes other HTTP errors and 429 through', async () => {
    const bad = setup(() => json({ detail: 'bad' }, 400));
    await expect(adapter.fetch(q('load.actual', 'DE-LU', DAY, HOUR_LATER), bad.ctx)).rejects.toThrow(HttpError);
    const limited = setup(() => json({}, 429, { 'retry-after': '3600' }));
    await expect(adapter.fetch(q('load.actual', 'DE-LU', DAY, HOUR_LATER), limited.ctx)).rejects.toThrow(RateLimitError);
  });

  it('rejects a body that does not match the time axis', async () => {
    const { ctx } = setup(() => json({ unix_seconds: [1, 2], price: [1], unit: 'EUR / MWh' }));
    await expect(adapter.fetch(q('price.dayAhead', 'DE-LU', DAY, HOUR_LATER), ctx)).rejects.toThrow(ParseError);
  });

  it('rejects queries it cannot serve', async () => {
    const { ctx, calls } = setup(() => json({}));
    await expect(adapter.fetch(q('load.actual', 'GB', DAY, HOUR_LATER), ctx)).rejects.toThrow(ConfigError);
    await expect(adapter.fetch(q('flow.physical', 'DE-LU', DAY, HOUR_LATER), ctx)).rejects.toThrow(ConfigError);
    await expect(adapter.fetch(q('load.actual', 'DE-LU', HOUR_LATER, DAY), ctx)).rejects.toThrow(ConfigError);
    expect(calls).toHaveLength(0);
  });

  it('priceLicence treats anything but CC BY 4.0 as restricted', () => {
    expect(priceLicence('CC BY 4.0 from SMARD').redistributable).toBe(true);
    expect(priceLicence('Not CC BY 4.0').redistributable).toBe(false);
    expect(priceLicence(undefined)).toMatchObject({ id: 'RESTRICTED', redistributable: false });
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('EnerginetAdapter', () => {
  const adapter = new EnerginetAdapter();
  const START = '2026-12-09T23:00:00Z';
  const END = '2026-12-09T23:15:00Z';

  it('maps Prodex wind and solar columns to psrTypes at PT5M, asking for Danish local dates', async () => {
    const { ctx, calls } = setup(() => json(fixture('energinet/prodex_dk1.json')));
    const series = await adapter.fetch(q('generation.actual', 'DK1', START, END), ctx);
    expect(series.map((s) => s.psrType)).toEqual(['B16', 'B18', 'B19']);
    const offshore = series.find((s) => s.psrType === 'B18')!;
    expect(offshore).toMatchObject({ resolution: 'PT5M', unit: 'MW' });
    expect(offshore.licence).toMatchObject({ id: 'CC-BY-4.0', redistributable: true });
    expect(values(offshore)).toEqual([2396.52002, 2395.159912, 2388.149902]);
    const url = calls[0]!.url;
    expect(url.pathname).toBe('/dataset/ElectricityProdex5MinRealtime');
    // 23:00 UTC on 9 December is midnight on 10 December in Denmark.
    expect(url.searchParams.get('start')).toBe('2026-12-10');
    expect(url.searchParams.get('end')).toBe('2026-12-11');
    expect(JSON.parse(url.searchParams.get('filter')!)).toEqual({ PriceArea: ['DK1'] });
    expect(url.searchParams.get('sort')).toBe('Minutes5UTC ASC');
  });

  it('turns the exchange column (+ = import) into a flow from the price area', async () => {
    const { ctx } = setup(() => json(fixture('energinet/prodex_dk1.json')));
    const [series] = await adapter.fetch(q('flow.physical', 'DK1', START, END, { areaTo: 'DE-LU' }), ctx);
    expect(series).toMatchObject({ area: 'DK1', areaTo: 'DE-LU' });
    expect(values(series!)).toEqual([-987.419983, -1361.670044, -1400.23999]);
  });

  it('marks day-ahead prices restricted (synthetic fixture)', async () => {
    const { ctx, calls } = setup(() => json(fixture('energinet/dayahead_dk1_synthetic.json')));
    const [series] = await adapter.fetch(q('price.dayAhead', 'DK1', START, '2026-12-09T23:30:00Z'), ctx);
    expect(series).toMatchObject({ unit: 'EUR/MWh', resolution: 'PT15M' });
    expect(series?.licence).toEqual(ENERGINET_PRICE_LICENCE);
    expect(series?.licence.redistributable).toBe(false);
    expect(values(series!)).toEqual([100.5, 95.25]);
    expect(calls[0]!.url.pathname).toBe('/dataset/DayAheadPrices');
  });

  it('covers the spring DST day: asks for the local date and keeps 23 hours of UTC records', async () => {
    // 29 March 2026 in Denmark runs from 2026-03-28T23:00Z to 2026-03-29T22:00Z (23 hours).
    const from = utc('2026-03-28T23:00:00Z');
    const records: Record<string, unknown>[] = [];
    for (let t = from; t <= utc('2026-03-29T22:00:00Z'); t += 300_000) {
      records.push({ Minutes5UTC: new Date(t).toISOString().slice(0, 19), PriceArea: 'DK2', SolarPower: 1 });
    }
    records.push({ Minutes5UTC: '2026-03-29T12:00:00', PriceArea: 'DK1', SolarPower: 999 });
    const { ctx, calls } = setup(() => json({ total: records.length, records }));
    const [series] = await adapter.fetch(
      q('generation.actual', 'DK2', '2026-03-28T23:00:00Z', '2026-03-29T22:00:00Z', { psrType: 'B16' }),
      ctx,
    );
    expect(calls[0]!.url.searchParams.get('start')).toBe('2026-03-29');
    expect(calls[0]!.url.searchParams.get('end')).toBe('2026-03-30');
    expect(series?.points).toHaveLength(23 * 12);
    expect(values(series!).every((v) => v === 1)).toBe(true);
  });

  it('pages with offset until total is reached', async () => {
    const all = JSON.parse(fixture('energinet/prodex_dk1.json')) as { records: unknown[] };
    const { ctx, calls } = setup((url) => {
      const offset = Number(url.searchParams.get('offset'));
      return json({ total: 3, records: offset === 0 ? all.records.slice(0, 2) : all.records.slice(2) });
    });
    const [series] = await adapter.fetch(q('generation.actual', 'DK1', START, END, { psrType: 'B19' }), ctx);
    expect(calls.map((c) => c.url.searchParams.get('offset'))).toEqual(['0', '2']);
    expect(series?.points).toHaveLength(3);
  });

  it('throws NoDataError for an empty result and ConfigError for a border or psrType it does not publish', async () => {
    const empty = setup(() => json({ total: 0, records: [] }));
    await expect(adapter.fetch(q('generation.actual', 'DK1', START, END), empty.ctx)).rejects.toThrow(NoDataError);
    const none = setup(() => json({}));
    await expect(adapter.fetch(q('flow.physical', 'DK1', START, END, { areaTo: 'PL' }), none.ctx)).rejects.toThrow(ConfigError);
    await expect(adapter.fetch(q('generation.actual', 'DK1', START, END, { psrType: 'B14' }), none.ctx)).rejects.toThrow(ConfigError);
    expect(none.calls).toHaveLength(0);
  });

  it('joins 7-day chunks without gaps or duplicates although each request asks for whole local days (synthetic)', async () => {
    const { ctx, calls } = setup((url) => {
      // Every 5-minute record of the requested Danish local days (CET in December, UTC+1).
      const from = utc(`${url.searchParams.get('start')}T00:00:00Z`) - 3_600_000;
      const to = utc(`${url.searchParams.get('end')}T00:00:00Z`) - 3_600_000;
      const records = [];
      for (let t = from; t < to; t += 300_000) {
        records.push({ Minutes5UTC: new Date(t).toISOString().slice(0, 19), PriceArea: 'DK1', OnshoreWindPower: 1 });
      }
      return json({ total: records.length, records });
    });
    const [series] = await adapter.fetch(q('generation.actual', 'DK1', '2026-12-01T05:00:00Z', '2026-12-09T05:00:00Z', { psrType: 'B19' }), ctx);
    expect(calls).toHaveLength(2);
    const t = series!.points.map((p) => p.t);
    expect(t).toHaveLength(8 * 288);
    expect(t[0]).toBe(utc('2026-12-01T05:00:00Z'));
    expect(t.every((x, i) => i === 0 || x - t[i - 1]! === 300_000)).toBe(true);
  });

  it('passes HTTP errors and 429 through', async () => {
    const bad = setup(() => json({ message: 'bad' }, 400));
    await expect(adapter.fetch(q('generation.actual', 'DK1', START, END), bad.ctx)).rejects.toThrow(HttpError);
    const limited = setup(() => json({}, 429, { 'retry-after': '3600' }));
    await expect(adapter.fetch(q('generation.actual', 'DK1', START, END), limited.ctx)).rejects.toThrow(RateLimitError);
  });

  it('parses UTC columns without an offset and rejects others', () => {
    expect(parseUtcColumn('2026-12-12T22:45:00', 'x')).toBe(utc('2026-12-12T22:45:00Z'));
    expect(parseUtcColumn('2026-12-12T22:45', 'x')).toBe(utc('2026-12-12T22:45:00Z'));
    expect(() => parseUtcColumn('2026-12-12T22:45:00+01:00', 'x')).toThrow(ParseError);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('OdreAdapter', () => {
  const adapter = new OdreAdapter();
  const START = '2026-12-10T00:00:00Z';
  const END = '2026-12-10T00:45:00Z';

  it('maps consommation to load.actual with an ISO where clause', async () => {
    const { ctx, calls } = setup(() => json(fixture('odre/eco2mix_fr.json')));
    const [series] = await adapter.fetch(q('load.actual', 'FR', START, END), ctx);
    expect(series).toMatchObject({ source: 'odre', area: 'FR', unit: 'MW', resolution: 'PT15M' });
    expect(series?.licence).toMatchObject({ id: 'etalab-2.0', redistributable: true });
    expect(values(series!)).toEqual([59352, 59671, 59251]);
    const url = calls[0]!.url;
    expect(url.pathname).toBe('/api/explore/v2.1/catalog/datasets/eco2mix-national-tr/records');
    expect(url.searchParams.get('where')).toBe(
      'date_heure >= "2026-12-10T00:00:00.000Z" AND date_heure < "2026-12-10T00:45:00.000Z"',
    );
  });

  it('maps prevision_j1 to load.forecastDayAhead', async () => {
    const { ctx } = setup(() => json(fixture('odre/eco2mix_fr.json')));
    const [series] = await adapter.fetch(q('load.forecastDayAhead', 'FR', START, END), ctx);
    expect(series?.metric).toBe('load.forecastDayAhead');
    expect(values(series!)[0]).toBe(59800);
  });

  it('maps generation fields to psrTypes and reads numbers sent as strings', async () => {
    const { ctx } = setup(() => json(fixture('odre/eco2mix_fr.json')));
    const series = await adapter.fetch(q('generation.actual', 'FR', START, END), ctx);
    expect(series.map((s) => s.psrType).sort()).toEqual(['B01', 'B04', 'B05', 'B06', 'B10', 'B11', 'B12', 'B14', 'B16', 'B18', 'B19']);
    const runOfRiver = series.find((s) => s.psrType === 'B11')!;
    expect(values(runOfRiver)[0]).toBe(2706);
  });

  it('turns commercial exchanges (+ = import) into exchanges from FR', async () => {
    const { ctx } = setup(() => json(fixture('odre/eco2mix_fr.json')));
    const [series] = await adapter.fetch(q('exchange.scheduled', 'FR', START, END, { areaTo: 'GB' }), ctx);
    expect(series).toMatchObject({ metric: 'exchange.scheduled', area: 'FR', areaTo: 'GB' });
    expect(values(series!)[0]).toBe(1305);
  });

  it('asks one day per request and pages within a day', async () => {
    const { ctx, calls } = setup((url) => {
      const offset = Number(url.searchParams.get('offset'));
      if (offset > 0) return json({ total_count: 101, results: [] });
      return json({ total_count: offset === 0 && url.searchParams.get('where')!.includes('12-10T') ? 101 : 0, results: Array.from({ length: 100 }, () => ({})) });
    });
    await expect(adapter.fetch(q('load.actual', 'FR', '2026-12-10T00:00:00Z', '2026-12-12T00:00:00Z'), ctx)).rejects.toThrow(ParseError);
    // The first day is read in full (two pages) before the malformed rows are parsed.
    expect(calls.map((c) => c.url.searchParams.get('offset'))).toEqual(['0', '100', '0']);
  });

  it('throws NoDataError for an empty result, and passes 429 through', async () => {
    const empty = setup(() => json({ total_count: 0, results: [] }));
    await expect(adapter.fetch(q('load.actual', 'FR', START, END), empty.ctx)).rejects.toThrow(NoDataError);
    const limited = setup(() => json({}, 429, { 'retry-after': '3600' }));
    await expect(adapter.fetch(q('load.actual', 'FR', START, END), limited.ctx)).rejects.toThrow(RateLimitError);
  });

  it('rejects a border or psrType it does not publish before any request', async () => {
    const { ctx, calls } = setup(() => json({}));
    await expect(adapter.fetch(q('exchange.scheduled', 'FR', START, END, { areaTo: 'PL' }), ctx)).rejects.toThrow(ConfigError);
    await expect(adapter.fetch(q('generation.actual', 'FR', START, END, { psrType: 'B99' }), ctx)).rejects.toThrow(ConfigError);
    expect(calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('NesoAdapter', () => {
  function neso(sqlHandler: (sql: string) => Response) {
    return setup((url) => {
      if (url.pathname.endsWith('/package_show')) {
        const id = url.searchParams.get('id');
        return json(fixture(id === 'historic-demand-data' ? 'neso/package_demand.json' : 'neso/package_frequency.json'));
      }
      if (url.pathname.endsWith('/datastore_search_sql')) return sqlHandler(url.searchParams.get('sql') ?? '');
      return json({ success: false, error: { message: 'unexpected' } }, 404);
    });
  }

  function demandRows(date: string, periods: number) {
    return {
      success: true,
      result: {
        records: Array.from({ length: periods }, (_, i) => ({ SETTLEMENT_DATE: date, SETTLEMENT_PERIOD: i + 1, ND: 20000 + i })),
      },
    };
  }

  it('maps national demand to load.actual on settlement periods from local midnight', async () => {
    const { ctx, calls } = neso(() => json(fixture('neso/demand_sql_2025-03-30.json')));
    const [series] = await new NesoAdapter().fetch(q('load.actual', 'GB', '2025-03-30T00:00:00Z', '2025-03-30T01:30:00Z'), ctx);
    expect(series).toMatchObject({ source: 'neso', area: 'GB', unit: 'MW', resolution: 'PT30M' });
    expect(series?.licence).toMatchObject({ id: 'NESO-OD-1.0', redistributable: true });
    expect(values(series!)).toEqual([20203, 20625, 20081]);
    expect(times(series!)).toEqual(['2025-03-30T00:00:00.000Z', '2025-03-30T00:30:00.000Z', '2025-03-30T01:00:00.000Z']);
    const sql = calls[1]!.url.searchParams.get('sql')!;
    expect(sql).toContain('FROM "b2bde559-3455-4021-b179-dfe60c0337b0"');
    expect(sql).toContain(`"SETTLEMENT_DATE" >= '2025-03-30' AND "SETTLEMENT_DATE" <= '2025-03-30'`);
  });

  it('has 46 settlement periods on the spring DST day and 50 in autumn', async () => {
    const spring = neso(() => json(demandRows('2025-03-30', 46)));
    const [s] = await new NesoAdapter().fetch(q('load.actual', 'GB', '2025-03-30T00:00:00Z', '2025-03-30T23:00:00Z'), spring.ctx);
    expect(s?.points).toHaveLength(46);
    expect(times(s!).at(-1)).toBe('2025-03-30T22:30:00.000Z');

    const autumn = neso(() => json(demandRows('2025-10-26', 50)));
    // 26 October 2025 in London runs from 2025-10-25T23:00Z (BST) to 2025-10-27T00:00Z (GMT): 25 hours.
    const [a] = await new NesoAdapter().fetch(q('load.actual', 'GB', '2025-10-25T23:00:00Z', '2025-10-27T00:00:00Z'), autumn.ctx);
    expect(a?.points).toHaveLength(50);
    expect(times(a!)[0]).toBe('2025-10-25T23:00:00.000Z');
    expect(times(a!).at(-1)).toBe('2025-10-26T23:30:00.000Z');
    expect(autumn.calls[1]!.url.searchParams.get('sql')).toContain(`>= '2025-10-26' AND "SETTLEMENT_DATE" <= '2025-10-26'`);
  });

  it('maps the generation mix (UTC, numbers as strings) to psrTypes', async () => {
    const { ctx, calls } = neso(() => json(fixture('neso/generation_mix_sql.json')));
    const series = await new NesoAdapter().fetch(q('generation.actual', 'GB', '2026-12-11T15:30:00Z', '2026-12-11T16:30:00Z'), ctx);
    expect(series.map((s) => s.psrType).sort()).toEqual(['B01', 'B04', 'B05', 'B10', 'B14', 'B16', 'B20']);
    const gas = series.find((s) => s.psrType === 'B04')!;
    expect(values(gas)).toEqual([17290, 17524]);
    expect(gas.resolution).toBe('PT30M');
    expect(calls).toHaveLength(1); // the resource id is fixed, no package lookup
    const one = neso(() => json(fixture('neso/generation_mix_sql.json')));
    await new NesoAdapter().fetch(q('generation.actual', 'GB', '2026-12-11T15:30:00Z', '2026-12-11T16:30:00Z', { psrType: 'B14' }), one.ctx);
    expect(one.calls[0]!.url.searchParams.get('sql')).toMatch(/^SELECT "DATETIME","NUCLEAR" FROM/);
  });

  it('reads 1-second frequency from the monthly resource with text timestamps', async () => {
    const { ctx, calls } = neso(() => json(fixture('neso/frequency_sql.json')));
    const [series] = await new NesoAdapter().fetch(q('frequency', 'GB', '2026-11-01T00:00:00Z', '2026-11-01T00:00:03Z'), ctx);
    expect(series).toMatchObject({ area: 'GB', unit: 'Hz', resolution: 'PT1S' });
    expect(values(series!)).toEqual([49.981, 49.975, 49.968]);
    const sql = calls[1]!.url.searchParams.get('sql')!;
    expect(sql).toContain('FROM "3594668a-ef52-4286-aa34-c2b6e149f34e"');
    expect(sql).toContain(`"dtm" >= '2026-11-01' AND "dtm" < '2026-11-01 00:00:03'`);
  });

  it('caches the package lookup per adapter instance', async () => {
    const adapter = new NesoAdapter();
    const { ctx, calls } = neso(() => json(fixture('neso/frequency_sql.json')));
    const query = q('frequency', 'GB', '2026-11-01T00:00:00Z', '2026-11-01T00:00:03Z');
    await adapter.fetch(query, ctx);
    await adapter.fetch(query, ctx);
    expect(calls.filter((c) => c.url.pathname.endsWith('/package_show'))).toHaveLength(1);
  });

  it('throws NoDataError for a month without a resource', async () => {
    const { ctx, calls } = neso(() => json({ success: true, result: { records: [] } }));
    await expect(new NesoAdapter().fetch(q('frequency', 'GB', '2020-01-01T00:00:00Z', '2020-01-01T00:01:00Z'), ctx)).rejects.toThrow(NoDataError);
    // The package is loaded once more on a miss, in case NESO added the month since the first load.
    expect(calls.map((c) => c.url.pathname.split('/').pop())).toEqual(['package_show', 'package_show']);
  });

  it('asks for the generation mix in chunks of at most 365 days', async () => {
    const { ctx, calls } = neso(() => json(fixture('neso/generation_mix_sql.json')));
    await new NesoAdapter().fetch(q('generation.actual', 'GB', '2025-01-01T00:00:00Z', '2026-12-11T16:30:00Z', { psrType: 'B04' }), ctx);
    const sqls = calls.map((c) => c.url.searchParams.get('sql')!);
    expect(sqls).toHaveLength(2);
    expect(sqls[0]).toContain(`"DATETIME" >= '2025-01-01' AND "DATETIME" < '2026-01-01'`);
    expect(sqls[1]).toContain(`"DATETIME" >= '2026-01-01' AND "DATETIME" < '2026-12-11 16:30:00'`);
  });

  it('fails rather than truncates when a query hits the row limit', async () => {
    const records = Array.from({ length: 32_000 }, (_, i) => ({ DATETIME: new Date(utc('2026-01-01T00:00:00Z') + i * 1_800_000).toISOString(), GAS: 1 }));
    const { ctx } = neso(() => json({ success: true, result: { records } }));
    await expect(new NesoAdapter().fetch(q('generation.actual', 'GB', '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z'), ctx)).rejects.toThrow(
      /row limit/,
    );
  });

  it('skips forecast rows of the demand file and rejects an unknown psrType', async () => {
    const rows = demandRows('2026-12-01', 4);
    rows.result.records.forEach((r, i) => Object.assign(r, { FORECAST_ACTUAL_INDICATOR: i < 2 ? 'A' : 'F' }));
    const { ctx } = neso(() => json(rows));
    const [series] = await new NesoAdapter().fetch(q('load.actual', 'GB', '2026-12-01T00:00:00Z', '2026-12-01T02:00:00Z'), ctx);
    expect(values(series!)).toEqual([20000, 20001]);
    const none = neso(() => json({}));
    await expect(new NesoAdapter().fetch(q('generation.actual', 'GB', '2026-12-01T00:00:00Z', '2026-12-01T02:00:00Z', { psrType: 'B99' }), none.ctx)).rejects.toThrow(
      ConfigError,
    );
    expect(none.calls).toHaveLength(0);
  });

  it('turns success: false into HttpError and passes 429 through', async () => {
    const failed = neso(() => json({ success: false, error: { message: 'Not authorized to call function' } }));
    const err = await new NesoAdapter()
      .fetch(q('load.actual', 'GB', '2025-03-30T00:00:00Z', '2025-03-30T01:30:00Z'), failed.ctx)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(err).not.toBeInstanceOf(RateLimitError);
    expect((err as HttpError).message).toMatch(/Not authorized/);
    expect((err as HttpError).status).toBe(200);
    const limited = setup(() => json({}, 429, { 'retry-after': '3600' }));
    await expect(new NesoAdapter().fetch(q('load.actual', 'GB', '2025-03-30T00:00:00Z', '2025-03-30T01:30:00Z'), limited.ctx)).rejects.toThrow(
      RateLimitError,
    );
  });

  it('helpers: SQL instants, UTC parsing, settlement periods and frequency chunks', () => {
    expect(sqlInstant(utc('2026-11-01T00:00:00Z'))).toBe('2026-11-01');
    expect(sqlInstant(utc('2026-11-01T08:00:01Z'))).toBe('2026-11-01 08:00:01');
    expect(parseUtc('2026-11-01', 'x')).toBe(utc('2026-11-01T00:00:00Z'));
    expect(parseUtc('2026-11-01 00:00:01', 'x')).toBe(utc('2026-11-01T00:00:01Z'));
    expect(parseUtc('2026-11-01T00:00:01', 'x')).toBe(utc('2026-11-01T00:00:01Z'));
    expect(() => parseUtc('01/11/2026', 'x')).toThrow(ParseError);
    expect(settlementPeriodStart('2025-07-01', 1)).toBe(utc('2025-06-30T23:00:00Z'));
    const chunks = frequencyChunks(utc('2026-10-31T20:00:00Z'), utc('2026-11-01T10:00:00Z'));
    expect(chunks.map((c) => new Date(c.start).toISOString().slice(0, 16))).toEqual([
      '2026-10-31T20:00',
      '2026-11-01T00:00',
      '2026-11-01T08:00',
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('FingridAdapter', () => {
  const adapter = new FingridAdapter();
  const KEY = 'test-fingrid-key-0123';
  const env = { FINGRID_API_KEY: KEY };

  it('needs an API key and sends nothing without it', async () => {
    const { ctx, calls } = setup(() => json({}));
    await expect(adapter.fetch(q('load.actual', 'FI', '2023-06-01T00:00:00Z', '2023-06-01T01:00:00Z'), ctx)).rejects.toThrow(ConfigError);
    expect(calls).toHaveLength(0);
  });

  it('reads consumption across the PT60M -> PT15M change (synthetic fixture) with the key in a header', async () => {
    const { ctx, calls } = setup(() => json(fixture('fingrid/consumption_synthetic.json')), env);
    const series = await adapter.fetch(q('load.actual', 'FI', '2023-05-31T22:00:00Z', '2023-06-01T00:45:00Z'), ctx);
    expect(series.map((s) => s.resolution)).toEqual(['PT60M', 'PT15M']);
    expect(values(series[0]!)).toEqual([8000, 7900]);
    expect(values(series[1]!)).toEqual([7800, 7810, 7820]);
    expect(series[0]?.licence).toMatchObject({ id: 'CC-BY-4.0', redistributable: true });
    const { url, init } = calls[0]!;
    expect(url.pathname).toBe('/api/datasets/124/data');
    expect(url.searchParams.get('startTime')).toBe('2023-05-31T22:00:00.000Z');
    expect(url.searchParams.get('endTime')).toBe('2023-06-01T00:44:59.999Z');
    expect(url.toString()).not.toContain(KEY);
    expect(new Headers(init.headers).get('x-api-key')).toBe(KEY);
  });

  it('maps wind, flows and Nordic frequency to their datasets', async () => {
    const rows = (start: string, step: number, n: number) => ({
      data: Array.from({ length: n }, (_, i) => ({ startTime: new Date(utc(start) + i * step).toISOString(), value: 50 + i / 100 })),
      pagination: { lastPage: 1 },
    });
    const { ctx, calls } = setup((url) => json(rows('2026-12-01T00:00:00Z', url.pathname.includes('/177/') ? 180_000 : 900_000, 4)), env);
    const [wind] = await adapter.fetch(q('generation.actual', 'FI', '2026-12-01T00:00:00Z', '2026-12-01T01:00:00Z'), ctx);
    expect(wind).toMatchObject({ psrType: 'B19', resolution: 'PT15M' });
    const [flow] = await adapter.fetch(q('flow.physical', 'FI', '2026-12-01T00:00:00Z', '2026-12-01T01:00:00Z', { areaTo: 'SE1' }), ctx);
    expect(flow).toMatchObject({ areaTo: 'SE1' });
    const [freq] = await adapter.fetch(q('frequency', 'NORDIC', '2026-12-01T00:00:00Z', '2026-12-01T00:12:00Z'), ctx);
    expect(freq).toMatchObject({ area: 'NORDIC', unit: 'Hz', resolution: 'PT3M' });
    expect(calls.map((c) => c.url.pathname)).toEqual(['/api/datasets/75/data', '/api/datasets/60/data', '/api/datasets/177/data']);
  });

  it('follows pagination.lastPage', async () => {
    const body = JSON.parse(fixture('fingrid/consumption_synthetic.json')) as { data: unknown[] };
    const { ctx, calls } = setup((url) => {
      const page = Number(url.searchParams.get('page'));
      return json({ data: page === 1 ? body.data.slice(0, 2) : body.data.slice(2), pagination: { lastPage: 2 } });
    }, env);
    const series = await adapter.fetch(q('load.actual', 'FI', '2023-05-31T22:00:00Z', '2023-06-01T00:45:00Z'), ctx);
    expect(calls.map((c) => c.url.searchParams.get('page'))).toEqual(['1', '2']);
    expect(series.flatMap((s) => s.points)).toHaveLength(5);
  });

  it('throws NoDataError for an empty result and ConfigError for a border or psrType it does not publish', async () => {
    const empty = setup(() => json({ data: [], pagination: { lastPage: 1 } }), env);
    await expect(adapter.fetch(q('load.actual', 'FI', '2023-06-01T00:00:00Z', '2023-06-01T01:00:00Z'), empty.ctx)).rejects.toThrow(NoDataError);
    const none = setup(() => json({}), env);
    await expect(adapter.fetch(q('flow.physical', 'FI', '2023-06-01T00:00:00Z', '2023-06-01T01:00:00Z', { areaTo: 'RU' }), none.ctx)).rejects.toThrow(
      ConfigError,
    );
    await expect(adapter.fetch(q('generation.actual', 'FI', '2023-06-01T00:00:00Z', '2023-06-01T01:00:00Z', { psrType: 'B16' }), none.ctx)).rejects.toThrow(
      ConfigError,
    );
    expect(none.calls).toHaveLength(0);
  });

  it('takes the resolution of a lone row from its endTime (synthetic)', async () => {
    const data = [{ datasetId: 124, startTime: '2023-05-01T10:00:00.000Z', endTime: '2023-05-01T11:00:00.000Z', value: 9000 }];
    const { ctx } = setup(() => json({ data, pagination: { lastPage: 1 } }), env);
    const series = await adapter.fetch(q('load.actual', 'FI', '2023-05-01T10:00:00Z', '2023-05-01T11:00:00Z'), ctx);
    expect(series.map((s) => s.resolution)).toEqual(['PT60M']);
    expect(values(series[0]!)).toEqual([9000]);
  });

  it('joins 31-day chunks without gaps or duplicates (synthetic)', async () => {
    const { ctx, calls } = setup((url) => {
      const from = utc(url.searchParams.get('startTime')!);
      const to = utc(url.searchParams.get('endTime')!);
      const data = [];
      for (let t = from; t <= to; t += 900_000) {
        data.push({ startTime: new Date(t).toISOString(), endTime: new Date(t + 900_000).toISOString(), value: 1 });
      }
      return json({ data, pagination: { lastPage: 1 } });
    }, env);
    const [series] = await adapter.fetch(q('load.actual', 'FI', '2026-10-01T00:00:00Z', '2026-11-05T00:00:00Z'), ctx);
    expect(calls).toHaveLength(2);
    const t = series!.points.map((p) => p.t);
    expect(t).toHaveLength(35 * 96);
    expect(t.every((x, i) => i === 0 || x - t[i - 1]! === 900_000)).toBe(true);
  });

  it('passes HTTP errors and 429 through without leaking the key', async () => {
    // The body echoes the key, as a misbehaving server might; the client masks it in the error message.
    const denied = setup(() => json({ message: `Access denied for key ${KEY}` }, 403), env);
    const err = await adapter.fetch(q('load.actual', 'FI', '2023-06-01T00:00:00Z', '2023-06-01T01:00:00Z'), denied.ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpError);
    expect(String((err as Error).message)).not.toContain(KEY);
    const limited = setup(() => json({}, 429, { 'retry-after': '3600' }), env);
    await expect(adapter.fetch(q('load.actual', 'FI', '2023-06-01T00:00:00Z', '2023-06-01T01:00:00Z'), limited.ctx)).rejects.toThrow(
      RateLimitError,
    );
  });
});

// ---------------------------------------------------------------------------------------------------------------

describe('cross-source comparability', () => {
  it('ODRÉ and Energy-Charts give comparable FR series for the same query', async () => {
    const odre = setup(() => json(fixture('odre/eco2mix_fr.json')));
    const ec = setup(() => json(fixture('energy-charts/public_power_fr.json')));
    for (const query of [
      q('load.actual', 'FR', '2026-12-10T00:00:00Z', '2026-12-10T00:30:00Z'),
      q('generation.actual', 'FR', '2026-12-10T00:00:00Z', '2026-12-10T00:30:00Z', { psrType: 'B14' }),
    ]) {
      const [a] = await new OdreAdapter().fetch(query, odre.ctx);
      const [b] = await new EnergyChartsAdapter().fetch(query, ec.ctx);
      expect(a && b).toBeTruthy();
      for (const key of ['metric', 'area', 'psrType', 'unit', 'resolution'] as const) expect(a![key]).toEqual(b![key]);
      expect(times(a!)).toEqual(times(b!));
      expect(a!.licence.redistributable && b!.licence.redistributable).toBe(true);
      a!.points.forEach((p, i) => {
        const other = b!.points[i]!.v as number;
        expect(Math.abs((p.v as number) - other) / other).toBeLessThan(0.03);
      });
    }
  });
});
