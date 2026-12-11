import { readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  ENTSOE_TP_LICENCE,
  HttpError,
  NoDataError,
  ParseError,
  latestOutageVersions,
  type Outage,
  type Series,
} from '../src/core/index.js';
import { HttpClient, type FetchLike, type Sleep } from '../src/http/index.js';
import {
  ENTSOE_REJECTED,
  ENTSOE_TRUNCATED,
  EntsoeAdapter,
  PRICE_PT15M_FROM,
  createDefaultRegistry,
  formatEntsoePeriod,
  type SeriesQuery,
} from '../src/sources/index.js';
import { metricParams, outageParams } from '../src/sources/entsoe/params.js';
import type { OutageQuery } from '../src/sources/types.js';
import { applyPriceResolutionRule, convertTimeSeries } from '../src/sources/entsoe/timeseries.js';
import { children, expandPeriod, parseXml } from '../src/sources/entsoe/xml.js';
import { isZip, readZip } from '../src/sources/entsoe/zip.js';

const TOKEN = 'synthetic-test-token-7f3a91';
const FIXTURES = new URL('./fixtures/entsoe/', import.meta.url);
const fixture = (name: string): string => readFileSync(new URL(name, FIXTURES), 'utf8');
const T = (iso: string): number => Date.parse(iso);
const HOUR = 3_600_000;
const QUARTER = 900_000;

type Reply = Response | ((url: URL) => Response);

/** An HTTP client on a fake clock whose fetch serves `replies` in order and records every URL. */
function setup(replies: Reply[], env: Record<string, string | undefined> = { ENTSOE_API_TOKEN: TOKEN }) {
  const urls: URL[] = [];
  const sleeps: number[] = [];
  let now = 1_000_000;
  const fetch: FetchLike = async (input) => {
    const url = new URL(String(input));
    urls.push(url);
    const next = replies.shift();
    if (next === undefined) throw new Error(`unexpected request ${url.searchParams.get('documentType')}`);
    return typeof next === 'function' ? next(url) : next;
  };
  const sleep: Sleep = async (ms) => {
    sleeps.push(ms);
    now += ms;
  };
  const http = new HttpClient({ fetch, sleep, now: () => now, random: () => 0.5 });
  return { adapter: new EntsoeAdapter(), ctx: { http, env }, urls, sleeps };
}

const xml = (body: string, status = 200): Response =>
  new Response(body, { status, headers: { 'content-type': 'text/xml' } });

function values(s: Series | undefined): (number | null)[] {
  return (s?.points ?? []).map((p) => p.v);
}

function find(series: Series[], match: Partial<Series>): Series | undefined {
  return series.find((s) => Object.entries(match).every(([k, v]) => s[k as keyof Series] === v));
}

/** A minimal ZIP writer (no CRC: the reader does not check it). */
function makeZip(files: { name: string; text: string; store?: boolean }[]): Uint8Array {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const file of files) {
    const name = Buffer.from(file.name, 'utf8');
    const raw = Buffer.from(file.text, 'utf8');
    const data = file.store ? raw : deflateRawSync(raw);
    const method = file.store ? 0 : 8;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    locals.push(local, name, data);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, eocd]));
}

const zipResponse = (bytes: Uint8Array): Response =>
  new Response(bytes, { status: 200, headers: { 'content-type': 'application/zip' } });

describe('ENTSO-E adapter: metrics', () => {
  it('parses day-ahead prices across the 1 Oct 2025 resolution change', async () => {
    const { adapter, ctx, urls } = setup([xml(fixture('price-dayahead-de-lu-resolution-change.xml'))]);
    const series = await adapter.fetch(
      { metric: 'price.dayAhead', area: 'de-lu', start: T('2025-09-29T22:00Z'), end: T('2025-10-02T22:00Z') },
      ctx,
    );
    const url = urls[0]!;
    expect(url.searchParams.get('documentType')).toBe('A44');
    expect(url.searchParams.get('in_Domain')).toBe('10Y1001A1001A82H');
    expect(url.searchParams.get('periodStart')).toBe('202509292200');
    expect(url.searchParams.get('periodEnd')).toBe('202510022200');
    expect(url.searchParams.get('securityToken')).toBe(TOKEN);
    expect(series.map((s) => s.resolution)).toEqual(['PT60M', 'PT15M']);

    const hourly = find(series, { resolution: 'PT60M' })!;
    expect(hourly.area).toBe('DE-LU');
    expect(hourly.unit).toBe('EUR/MWh');
    expect(hourly.licence).toEqual(ENTSOE_TP_LICENCE);
    // Only 30 Sep is hourly; the hourly series of 1 Oct is dropped by the rule.
    expect(hourly.points).toHaveLength(24);
    expect(hourly.points[0]!.t).toBe(T('2025-09-29T22:00Z'));
    expect(values(hourly).slice(0, 9)).toEqual([80.5, 80.5, 80.5, 80.5, 80.5, 80.5, 80.5, 95.25, 95.25]);
    expect(values(hourly).at(-1)).toBe(90);

    const quarter = find(series, { resolution: 'PT15M' })!;
    expect(quarter.points).toHaveLength(192);
    expect(quarter.points[0]!.t).toBe(T('2025-09-30T22:00Z'));
    expect(values(quarter).slice(0, 3)).toEqual([71, 69.5, 69.5]);
    expect(quarter.points[96]!.v).toBe(-5.1);
    expect(quarter.points.at(-1)!.t).toBe(T('2025-10-02T21:45Z'));
  });

  it('keeps PT60M before and PT15M from the switch day only where a day has both', () => {
    expect(PRICE_PT15M_FROM).toBe('2025-10-01');
    const mk = (resolution: 'PT60M' | 'PT15M', iso: string): Series => ({
      source: 'entsoe',
      metric: 'price.dayAhead',
      area: 'DE-LU',
      resolution,
      unit: 'EUR/MWh',
      licence: ENTSOE_TP_LICENCE,
      points: [{ t: T(iso), v: 1 }],
    });
    // A day before the switch that only has PT15M keeps it.
    const kept = applyPriceResolutionRule([mk('PT15M', '2025-09-10T10:00Z')]);
    expect(kept).toHaveLength(1);
    const both = applyPriceResolutionRule([mk('PT15M', '2025-09-10T10:00Z'), mk('PT60M', '2025-09-10T10:00Z')]);
    expect(both.map((s) => s.resolution)).toEqual(['PT60M']);
  });

  it('parses actual load on the spring DST day with A01 gaps', async () => {
    const { adapter, ctx, urls } = setup([xml(fixture('load-actual-cz-spring-dst.xml'))]);
    const [series, ...rest] = await adapter.fetch(
      { metric: 'load.actual', area: 'CZ', start: T('2025-03-29T23:00Z'), end: T('2025-03-30T22:00Z') },
      ctx,
    );
    expect(rest).toHaveLength(0);
    expect(urls[0]!.searchParams.get('processType')).toBe('A16');
    expect(urls[0]!.searchParams.get('outBiddingZone_Domain')).toBe('10YCZ-CEPS-----N');
    expect(series!.resolution).toBe('PT15M');
    expect(series!.unit).toBe('MW');
    // 23 hours: 92 quarter-hours, position 10 left as a gap.
    expect(series!.points).toHaveLength(92);
    expect(series!.points[9]).toEqual({ t: T('2025-03-29T23:00Z') + 9 * QUARTER, v: null });
    expect(series!.points[10]!.v).toBe(6011);
    expect(series!.points.at(-1)!.t).toBe(T('2025-03-30T21:45Z'));
  });

  it('parses the day-ahead load forecast on the autumn DST day', async () => {
    const { adapter, ctx, urls } = setup([xml(fixture('load-forecast-cz-autumn-dst.xml'))]);
    const [series] = await adapter.fetch(
      { metric: 'load.forecastDayAhead', area: 'CZ', start: T('2025-10-25T22:00Z'), end: T('2025-10-26T23:00Z') },
      ctx,
    );
    expect(urls[0]!.searchParams.get('processType')).toBe('A01');
    expect(series!.resolution).toBe('PT60M');
    expect(series!.points).toHaveLength(25);
    expect(series!.points[24]).toEqual({ t: T('2025-10-26T22:00Z'), v: 5250 });
  });

  it('parses actual generation per production type and drops consumption', async () => {
    const { adapter, ctx } = setup([xml(fixture('generation-actual-at.xml'))]);
    const series = await adapter.fetch(
      { metric: 'generation.actual', area: 'AT', start: T('2025-06-01T10:00Z'), end: T('2025-06-01T11:00Z') },
      ctx,
    );
    expect(series.map((s) => s.psrType)).toEqual(['B04', 'B10']);
    expect(values(find(series, { psrType: 'B04' }))).toEqual([410, 415, 420, 418]);
    expect(values(find(series, { psrType: 'B10' }))).toEqual([250, 260, 0, 0]);
  });

  it('parses the wind and solar forecast and passes psrType', async () => {
    const { adapter, ctx, urls } = setup([xml(fixture('generation-forecast-wind-solar-de-lu.xml'))]);
    const series = await adapter.fetch(
      { metric: 'generation.forecastWindSolar', area: 'DE-LU', start: T('2025-06-01T10:00Z'), end: T('2025-06-01T13:00Z') },
      ctx,
    );
    expect(urls[0]!.searchParams.get('documentType')).toBe('A69');
    expect(values(find(series, { psrType: 'B16' }))).toEqual([41000, 43500, 42000]);
    expect(values(find(series, { psrType: 'B19' }))).toEqual([12000, 11000, 9800]);
  });

  it('parses installed capacity per year', async () => {
    const { adapter, ctx } = setup([xml(fixture('capacity-installed-fr.xml'))]);
    const series = await adapter.fetch(
      { metric: 'capacity.installed', area: 'FR', start: T('2024-12-31T23:00Z'), end: T('2025-12-31T23:00Z') },
      ctx,
    );
    expect(series.map((s) => [s.psrType, s.resolution, values(s)])).toEqual([
      ['B14', 'P1Y', [61370]],
      ['B16', 'P1Y', [22000]],
    ]);
  });

  it.each([
    ['flow.physical', 'flow-physical-cz-de-lu.xml', 'A11', [1200, 1150.5, 980, 1010]],
    ['exchange.scheduled', 'exchange-scheduled-cz-de-lu.xml', 'A09', [800, 800, 750, 700]],
    ['capacity.offeredDayAhead', 'capacity-offered-cz-de-lu.xml', 'A31', [1500, 1500, 1400, 1400]],
  ] as const)('parses %s on a border', async (metric, file, documentType, expected) => {
    const { adapter, ctx, urls } = setup([xml(fixture(file))]);
    const [series] = await adapter.fetch(
      { metric, area: 'CZ', areaTo: 'DE-LU', start: T('2025-06-01T00:00Z'), end: T('2025-06-01T04:00Z') },
      ctx,
    );
    const p = urls[0]!.searchParams;
    expect(p.get('documentType')).toBe(documentType);
    expect(p.get('out_Domain')).toBe('10YCZ-CEPS-----N');
    expect(p.get('in_Domain')).toBe('10Y1001A1001A82H');
    if (metric === 'capacity.offeredDayAhead') {
      expect(p.get('auction.Type')).toBe('A01');
      expect(p.get('contract_MarketAgreement.Type')).toBe('A01');
    }
    expect(series!.area).toBe('CZ');
    expect(series!.areaTo).toBe('DE-LU');
    expect(values(series)).toEqual(expected);
  });

  it('sums internal redispatching volumes per timestamp', async () => {
    const { adapter, ctx, urls } = setup([xml(fixture('redispatch-cz-internal.xml'))]);
    const [series] = await adapter.fetch(
      {
        metric: 'congestion.redispatchVolume',
        area: 'CZ',
        areaTo: 'CZ',
        start: T('2025-06-01T10:00Z'),
        end: T('2025-06-01T11:00Z'),
      },
      ctx,
    );
    expect(urls[0]!.searchParams.get('documentType')).toBe('A63');
    expect(urls[0]!.searchParams.get('businessType')).toBe('A85');
    expect(series!.unit).toBe('MW');
    expect(values(series)).toEqual([70, 80, 30, 30]);
  });

  it('trims points outside the query interval', async () => {
    const { adapter, ctx } = setup([xml(fixture('flow-physical-cz-de-lu.xml'))]);
    const [series] = await adapter.fetch(
      { metric: 'flow.physical', area: 'CZ', areaTo: 'DE-LU', start: T('2025-06-01T01:00Z'), end: T('2025-06-01T03:00Z') },
      ctx,
    );
    expect(values(series)).toEqual([1150.5, 980]);
  });
});

describe('ENTSO-E adapter: requests', () => {
  it('splits long periods into yearly chunks', async () => {
    const { adapter, ctx, urls } = setup([
      xml(fixture('ack-no-data.xml')),
      xml(fixture('flow-physical-cz-de-lu.xml')),
    ]);
    const [series] = await adapter.fetch(
      { metric: 'flow.physical', area: 'CZ', areaTo: 'DE-LU', start: T('2024-01-01T00:00Z'), end: T('2025-06-01T04:00Z') },
      ctx,
    );
    expect(urls.map((u) => [u.searchParams.get('periodStart'), u.searchParams.get('periodEnd')])).toEqual([
      ['202401010000', '202501010000'],
      ['202501010000', '202506010400'],
    ]);
    expect(series!.points).toHaveLength(4);
  });

  it('pages with offset while a page is full', async () => {
    const page = (count: number, firstHour: number): string => {
      const ts = Array.from({ length: count }, (_, i) => {
        const t = new Date(T('2025-06-01T00:00Z') + (firstHour + i) * HOUR).toISOString().slice(0, 16) + 'Z';
        const e = new Date(T(t) + HOUR).toISOString().slice(0, 16) + 'Z';
        return `<TimeSeries><mRID>${i}</mRID><businessType>A01</businessType><inBiddingZone_Domain.mRID>10YAT-APG------L</inBiddingZone_Domain.mRID><quantity_Measure_Unit.name>MAW</quantity_Measure_Unit.name><curveType>A01</curveType><MktPSRType><psrType>B04</psrType></MktPSRType><Period><timeInterval><start>${t}</start><end>${e}</end></timeInterval><resolution>PT60M</resolution><Point><position>1</position><quantity>${firstHour + i}</quantity></Point></Period></TimeSeries>`;
      });
      return `<?xml version="1.0"?><GL_MarketDocument>${ts.join('')}</GL_MarketDocument>`;
    };
    const { adapter, ctx, urls } = setup([xml(page(100, 0)), xml(page(20, 100))]);
    const [series] = await adapter.fetch(
      { metric: 'generation.actual', area: 'AT', start: T('2025-06-01T00:00Z'), end: T('2025-06-10T00:00Z') },
      ctx,
    );
    expect(urls.map((u) => u.searchParams.get('offset'))).toEqual([null, '100']);
    expect(series!.points).toHaveLength(120);
    expect(series!.points[119]!.v).toBe(119);
  });

  it('ends paging on an acknowledgement for a later page', async () => {
    const full = Array.from(
      { length: 100 },
      (_, i) =>
        `<TimeSeries><businessType>A01</businessType><inBiddingZone_Domain.mRID>10YAT-APG------L</inBiddingZone_Domain.mRID><quantity_Measure_Unit.name>MAW</quantity_Measure_Unit.name><curveType>A01</curveType><MktPSRType><psrType>B04</psrType></MktPSRType><Period><timeInterval><start>2025-06-01T00:00Z</start><end>2025-06-01T01:00Z</end></timeInterval><resolution>PT60M</resolution><Point><position>1</position><quantity>${i}</quantity></Point></Period></TimeSeries>`,
    ).join('');
    const { adapter, ctx, urls } = setup([
      xml(`<GL_MarketDocument>${full}</GL_MarketDocument>`),
      xml(fixture('ack-too-many.xml'), 400),
    ]);
    const [series] = await adapter.fetch(
      { metric: 'generation.actual', area: 'AT', start: T('2025-06-01T00:00Z'), end: T('2025-06-01T01:00Z') },
      ctx,
    );
    expect(urls).toHaveLength(2);
    expect(series!.points).toEqual([{ t: T('2025-06-01T00:00Z'), v: 99 }]);
  });

  /** One A63 TimeSeries with a single PT60M point at 2025-06-01T10:00Z. */
  const redispatchTs = (id: string, mw: number): string =>
    `<TimeSeries><mRID>${id}</mRID><businessType>A85</businessType><measurement_Unit.name>MAW</measurement_Unit.name><curveType>A03</curveType><Period><timeInterval><start>2025-06-01T10:00Z</start><end>2025-06-01T11:00Z</end></timeInterval><resolution>PT60M</resolution><Point><position>1</position><quantity>${mw}</quantity></Point></Period></TimeSeries>`;
  const redispatchPage = (ids: string[], mw: number): string =>
    `<Redispatch_MarketDocument>${ids.map((id) => redispatchTs(id, mw)).join('')}</Redispatch_MarketDocument>`;
  const ids = (prefix: string, n: number): string[] => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
  const redispatchQuery: SeriesQuery = {
    metric: 'congestion.redispatchVolume',
    area: 'CZ',
    areaTo: 'CZ',
    start: T('2025-06-01T10:00Z'),
    end: T('2025-06-01T11:00Z'),
  };

  it('sums redispatching volumes across pages', async () => {
    const { adapter, ctx, urls } = setup([xml(redispatchPage(ids('a', 100), 1)), xml(redispatchPage(['b'], 5))]);
    const [series] = await adapter.fetch(redispatchQuery, ctx);
    expect(urls.map((u) => u.searchParams.get('offset'))).toEqual([null, '100']);
    expect(values(series)).toEqual([105]);
  });

  it('stops paging when an endpoint ignores offset and repeats the first page', async () => {
    const page = redispatchPage(ids('a', 100), 1);
    const { adapter, ctx, urls } = setup([xml(page), xml(page)]);
    const [series] = await adapter.fetch(redispatchQuery, ctx);
    expect(urls).toHaveLength(2);
    expect(values(series)).toEqual([100]);
  });

  it('fails instead of dropping data when the last offset still returns a full page', async () => {
    const replies: Reply[] = Array.from({ length: 49 }, () => (url: URL) =>
      xml(redispatchPage(ids(`p${url.searchParams.get('offset') ?? 0}-`, 100), 1)),
    );
    const { adapter, ctx, urls } = setup(replies);
    await expect(adapter.fetch(redispatchQuery, ctx)).rejects.toMatchObject({ code: ENTSOE_TRUNCATED });
    expect(urls.at(-1)!.searchParams.get('offset')).toBe('4800');
  });

  it('rejects a document of the wrong kind', async () => {
    const { adapter, ctx } = setup([xml(fixture('outage-transmission-cz-de-lu.xml'))]);
    await expect(adapter.fetch(redispatchQuery, ctx)).rejects.toThrow(ParseError);
  });

  it('never lets a gap replace a published value', () => {
    const ts = (quantities: string): string =>
      `<TimeSeries><quantity_Measure_Unit.name>MAW</quantity_Measure_Unit.name><curveType>A01</curveType><Period><timeInterval><start>2025-06-01T00:00Z</start><end>2025-06-01T02:00Z</end></timeInterval><resolution>PT60M</resolution>${quantities}</Period></TimeSeries>`;
    const doc = parseXml(
      `<GL_MarketDocument>${ts('<Point><position>1</position><quantity>10</quantity></Point><Point><position>2</position><quantity>20</quantity></Point>')}${ts('<Point><position>2</position><quantity>25</quantity></Point>')}</GL_MarketDocument>`,
    );
    const [series] = convertTimeSeries(doc.node, {
      metric: 'load.actual',
      area: 'CZ',
      start: T('2025-06-01T00:00Z'),
      end: T('2025-06-01T02:00Z'),
    });
    expect(values(series)).toEqual([10, 25]);
  });

  it('retries 429 with backoff', async () => {
    const { adapter, ctx, urls, sleeps } = setup([
      new Response('Too many requests', { status: 429, headers: { 'retry-after': '7' } }),
      xml(fixture('flow-physical-cz-de-lu.xml')),
    ]);
    const [series] = await adapter.fetch(
      { metric: 'flow.physical', area: 'CZ', areaTo: 'DE-LU', start: T('2025-06-01T00:00Z'), end: T('2025-06-01T04:00Z') },
      ctx,
    );
    expect(urls).toHaveLength(2);
    expect(sleeps).toContain(7000);
    expect(series!.points).toHaveLength(4);
  });

  it('uses ENTSOE_API_URL when set', async () => {
    const { adapter, ctx, urls } = setup([xml(fixture('flow-physical-cz-de-lu.xml'))], {
      ENTSOE_API_TOKEN: TOKEN,
      ENTSOE_API_URL: 'https://mirror.example.test/api',
    });
    await adapter.fetch(
      { metric: 'flow.physical', area: 'CZ', areaTo: 'DE-LU', start: T('2025-06-01T00:00Z'), end: T('2025-06-01T04:00Z') },
      ctx,
    );
    expect(urls[0]!.origin).toBe('https://mirror.example.test');
  });
});

describe('ENTSO-E adapter: errors', () => {
  const flow: SeriesQuery = {
    metric: 'flow.physical',
    area: 'CZ',
    areaTo: 'DE-LU',
    start: T('2025-06-01T00:00Z'),
    end: T('2025-06-01T04:00Z'),
  };

  it.each([200, 400])('turns "No matching data found" with HTTP %i into NoDataError', async (status) => {
    const { adapter, ctx } = setup([xml(fixture('ack-no-data.xml'), status)]);
    const err = await adapter.fetch(flow, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(NoDataError);
    expect(String((err as Error).message)).not.toContain(TOKEN);
  });

  it('turns any other acknowledgement into HttpError with the reason and no token', async () => {
    const { adapter, ctx } = setup([xml(fixture('ack-too-many.xml'), 400)]);
    const err = (await adapter.fetch(flow, ctx).catch((e: unknown) => e)) as HttpError;
    expect(err).toBeInstanceOf(HttpError);
    expect(err.code).toBe(ENTSOE_REJECTED);
    expect(err.status).toBe(400);
    expect(err.message).toContain('exceeds allowed limit');
    expect(err.message).not.toContain(TOKEN);
    expect(err.url).not.toContain(TOKEN);
  });

  it('never puts the token in an error, even when the body echoes it', async () => {
    const echo = `<html><body>Unauthorized. securityToken=${TOKEN} is not valid (${TOKEN})</body></html>`;
    const { adapter, ctx } = setup([new Response(echo, { status: 401 })]);
    const err = (await adapter.fetch(flow, ctx).catch((e: unknown) => e)) as HttpError;
    expect(err).toBeInstanceOf(HttpError);
    expect(err.status).toBe(401);
    expect(err.message).toContain('Unauthorized');
    expect(JSON.stringify({ message: err.message, url: err.url, stack: err.stack })).not.toContain(TOKEN);
  });

  it('masks the token in an acknowledgement that quotes it', async () => {
    const ack = fixture('ack-too-many.xml').replace('Requested 400 documents', `Token ${TOKEN} requested 400 documents`);
    const { adapter, ctx } = setup([xml(ack, 400)]);
    const err = (await adapter.fetch(flow, ctx).catch((e: unknown) => e)) as HttpError;
    expect(err.message).not.toContain(TOKEN);
  });

  it.each([{}, { ENTSOE_API_TOKEN: '' }, { ENTSOE_API_TOKEN: '   ' }])(
    'throws ConfigError without a token (%o)',
    async (env) => {
      const { adapter, ctx, urls } = setup([], env);
      const err = await adapter.fetch(flow, ctx).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ConfigError);
      expect((err as Error).message).toContain('ENTSOE_API_TOKEN');
      expect(urls).toHaveLength(0);
    },
  );

  it('rejects metrics, zones and parameters it cannot serve with ConfigError', async () => {
    const { adapter, ctx } = setup([]);
    await expect(adapter.fetch({ ...flow, metric: 'frequency' }, ctx)).rejects.toThrow(ConfigError);
    await expect(adapter.fetch({ ...flow, area: 'XX' }, ctx)).rejects.toThrow(ConfigError);
    await expect(adapter.fetch({ ...flow, areaTo: 'XX' }, ctx)).rejects.toThrow(ConfigError);
    await expect(adapter.fetch({ ...flow, psrType: 'B14' }, ctx)).rejects.toThrow(ConfigError);
    await expect(adapter.fetch({ ...flow, areaTo: undefined } as SeriesQuery, ctx)).rejects.toThrow(/areaTo/);
    await expect(adapter.fetch({ ...flow, start: flow.end }, ctx)).rejects.toThrow(ConfigError);
  });

  it('validates the query before it looks for the token', async () => {
    const { adapter, ctx, urls } = setup([], {});
    const err = await adapter.fetch({ ...flow, area: 'XX' }, ctx).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).not.toContain('ENTSOE_API_TOKEN');
    const outage = await adapter
      .fetchOutages({ assetKind: 'transmission', area: 'CZ', start: flow.start, end: flow.end }, ctx)
      .catch((e: unknown) => e);
    expect(outage).toBeInstanceOf(ConfigError);
    expect((outage as Error).message).toMatch(/areaTo/);
    expect(urls).toHaveLength(0);
  });

  it('rejects a body that is not XML with ParseError', async () => {
    const { adapter, ctx } = setup([new Response('{"oops":true}', { status: 200 })]);
    await expect(adapter.fetch(flow, ctx)).rejects.toThrow(ParseError);
  });

  it('rejects unknown units', async () => {
    const body = fixture('flow-physical-cz-de-lu.xml').replace('>MAW<', '>KWH<');
    const { adapter, ctx } = setup([xml(body)]);
    await expect(adapter.fetch(flow, ctx)).rejects.toThrow(ParseError);
  });
});

describe('ENTSO-E request parameters', () => {
  const base = { start: 0, end: 1 };
  it('builds the documented parameters per metric', () => {
    expect(metricParams({ ...base, metric: 'generation.actual', area: 'CZ', psrType: 'B14' })).toEqual({
      documentType: 'A75',
      processType: 'A16',
      in_Domain: '10YCZ-CEPS-----N',
      psrType: 'B14',
    });
    expect(metricParams({ ...base, metric: 'congestion.redispatchVolume', area: 'CZ', areaTo: 'AT' }).businessType).toBe(
      'A46',
    );
  });

  it('validates psrType and areaTo', () => {
    const badPsr = { ...base, metric: 'generation.actual', area: 'CZ', psrType: 'B99' } as const;
    expect(() => metricParams(badPsr)).toThrow(ConfigError);
    expect(() => metricParams({ ...base, metric: 'generation.forecastWindSolar', area: 'CZ', psrType: 'B14' })).toThrow(
      ConfigError,
    );
    expect(() => metricParams({ ...base, metric: 'price.dayAhead', area: 'CZ', areaTo: 'AT' })).toThrow(ConfigError);
    expect(() => metricParams({ ...base, metric: 'flow.physical', area: 'CZ', psrType: 'B14', areaTo: 'AT' })).toThrow(
      ConfigError,
    );
  });

  it('builds outage parameters', () => {
    expect(outageParams({ ...base, assetKind: 'transmission', area: 'CZ', areaTo: 'DE-LU', kind: 'forced' })).toEqual({
      documentType: 'A78',
      in_Domain: '10Y1001A1001A82H',
      out_Domain: '10YCZ-CEPS-----N',
      businessType: 'A54',
    });
    expect(
      outageParams({ ...base, assetKind: 'production', area: 'CZ', assetId: '27W-X', status: 'cancelled' }),
    ).toEqual({ documentType: 'A77', biddingZone_Domain: '10YCZ-CEPS-----N', registeredResource: '27W-X', docStatus: 'A09' });
    expect(() => outageParams({ ...base, assetKind: 'transmission', area: 'CZ' })).toThrow(ConfigError);
    expect(() => outageParams({ ...base, assetKind: 'generation', area: 'CZ', areaTo: 'AT' })).toThrow(ConfigError);
  });

  it('rejects unknown outage enumerations from untyped callers', () => {
    const q = { ...base, assetKind: 'generation', area: 'CZ' } as const;
    expect(() => outageParams({ ...q, assetKind: 'pipeline' } as unknown as OutageQuery)).toThrow(ConfigError);
    expect(() => outageParams({ ...q, kind: 'foo' } as unknown as OutageQuery)).toThrow(/Unknown outage kind/);
    expect(() => outageParams({ ...q, status: 'toString' } as unknown as OutageQuery)).toThrow(/Unknown outage status/);
  });

  it('formats periods in UTC to the minute', () => {
    expect(formatEntsoePeriod(T('2025-03-30T01:59:59.999Z'))).toBe('202503300159');
  });
});

describe('ENTSO-E XML periods', () => {
  const period = (points: string, res = 'PT60M') =>
    children(
      parseXml(
        `<Doc><Period><timeInterval><start>2025-06-01T00:00Z</start><end>2025-06-01T03:00Z</end></timeInterval><resolution>${res}</resolution>${points}</Period></Doc>`,
      ).node,
      'Period',
    )[0]!;

  it('fills A03 and leaves A01 gaps', () => {
    const p = period('<Point><position>1</position><quantity>5</quantity></Point><Point><position>3</position><quantity>7</quantity></Point>');
    expect(expandPeriod(p, 'A03', 'quantity', 'test').points.map((x) => x.v)).toEqual([5, 5, 7]);
    expect(expandPeriod(p, 'A01', 'quantity', 'test').points.map((x) => x.v)).toEqual([5, null, 7]);
  });

  it('rejects out-of-range positions and unknown curve types', () => {
    const p = period('<Point><position>4</position><quantity>5</quantity></Point>');
    expect(() => expandPeriod(p, 'A01', 'quantity', 'test')).toThrow(ParseError);
    const q = period('<Point><position>1</position><quantity>5</quantity></Point>');
    expect(() => expandPeriod(q, 'A05', 'quantity', 'test')).toThrow(ParseError);
  });
});

describe('ENTSO-E outages', () => {
  const zip = makeZip([
    { name: 'a.xml', text: fixture('outage-generation-cz-rev1.xml') },
    { name: 'b.xml', text: fixture('outage-generation-cz-rev2.xml'), store: true },
    { name: 'c.xml', text: fixture('outage-generation-cz-forced.xml') },
    { name: 'readme.txt', text: 'not xml' },
  ]);

  it('reads every revision from a ZIP response', async () => {
    const { adapter, ctx, urls } = setup([zipResponse(zip)]);
    const outages = await adapter.fetchOutages(
      { assetKind: 'generation', area: 'CZ', start: T('2025-06-01T00:00Z'), end: T('2025-06-05T00:00Z') },
      ctx,
    );
    expect(urls[0]!.searchParams.get('documentType')).toBe('A80');
    expect(urls[0]!.searchParams.get('biddingZone_Domain')).toBe('10YCZ-CEPS-----N');
    expect(outages.map((o) => [o.documentId, o.revision, o.status, o.kind])).toEqual([
      ['SYNTH-OUTAGE-2', 1, 'active', 'forced'],
      ['SYNTH-OUTAGE-1', 1, 'active', 'planned'],
      ['SYNTH-OUTAGE-1', 2, 'cancelled', 'planned'],
    ]);
    const first = outages[1]!;
    expect(first).toMatchObject<Partial<Outage>>({
      source: 'entsoe',
      assetKind: 'generation',
      area: 'CZ',
      start: T('2025-06-02T06:00Z'),
      end: T('2025-06-02T10:00Z'),
      createdAt: T('2025-05-01T08:00Z'),
      assetId: '27W-SYNTH-UNIT-1',
      assetName: 'Synthetic Unit 1',
      psrType: 'B14',
      nominalMw: 500,
      availableMw: 0,
      unavailableMw: 500,
      reason: 'Maintenance',
    });
    expect(first.licence).toEqual(ENTSOE_TP_LICENCE);
    expect(outages[0]!.unavailableMw).toBe(300);

    const latest = latestOutageVersions([...outages].reverse());
    expect(latest.map((o) => [o.documentId, o.revision])).toEqual([
      ['SYNTH-OUTAGE-2', 1],
      ['SYNTH-OUTAGE-1', 2],
    ]);
  });

  it('parses transmission outages on a border', async () => {
    const { adapter, ctx, urls } = setup([
      zipResponse(makeZip([{ name: 'line.xml', text: fixture('outage-transmission-cz-de-lu.xml') }])),
    ]);
    const [outage] = await adapter.fetchOutages(
      { assetKind: 'transmission', area: 'CZ', areaTo: 'DE-LU', start: T('2025-06-03T00:00Z'), end: T('2025-06-04T00:00Z') },
      ctx,
    );
    expect(urls[0]!.searchParams.get('documentType')).toBe('A78');
    expect(outage).toMatchObject<Partial<Outage>>({
      assetKind: 'transmission',
      area: 'CZ',
      areaTo: 'DE-LU',
      assetId: '10T-SYNTH-LINE-1',
      assetName: 'Synthetic 400 kV line',
      psrType: 'B21',
      nominalMw: null,
      availableMw: 650,
      unavailableMw: null,
      reason: null,
    });
  });

  /** A minimal outage document; `body` goes inside the TimeSeries after businessType. */
  const outageDoc = (id: string, revision: number, status: string, body: string, docReason = ''): string =>
    `<Unavailability_MarketDocument><mRID>${id}</mRID><revisionNumber>${revision}</revisionNumber><docStatus><value>${status}</value></docStatus>${docReason}<TimeSeries><businessType>A53</businessType><start_DateAndOrTime.date>2025-06-03</start_DateAndOrTime.date><start_DateAndOrTime.time>05:00:00Z</start_DateAndOrTime.time><end_DateAndOrTime.date>2025-06-03</end_DateAndOrTime.date><end_DateAndOrTime.time>07:00:00Z</end_DateAndOrTime.time>${body}</TimeSeries></Unavailability_MarketDocument>`;
  const unit = (mrid: string): string =>
    `<biddingZone_Domain.mRID>10YCZ-CEPS-----N</biddingZone_Domain.mRID><production_RegisteredResource.mRID>${mrid}</production_RegisteredResource.mRID>`;
  const window = { area: 'CZ', start: T('2025-06-03T00:00Z'), end: T('2025-06-04T00:00Z') };

  it('emits one transmission outage per listed asset and prefers the TimeSeries reason', async () => {
    const assets = ['10T-A', '10T-B']
      .map((m) => `<Asset_RegisteredResource><mRID>${m}</mRID><name>Line ${m}</name></Asset_RegisteredResource>`)
      .join('');
    const doc = outageDoc(
      'SYNTH-T',
      1,
      'A05',
      `<in_Domain.mRID>10Y1001A1001A82H</in_Domain.mRID><out_Domain.mRID>10YCZ-CEPS-----N</out_Domain.mRID>${assets}<Reason><code>B19</code><text>Line work</text></Reason>`,
      '<Reason><code>A95</code></Reason>',
    );
    const { adapter, ctx } = setup([zipResponse(makeZip([{ name: 'a.xml', text: doc }]))]);
    const outages = await adapter.fetchOutages({ ...window, assetKind: 'transmission', areaTo: 'DE-LU' }, ctx);
    expect(outages.map((o) => [o.assetId, o.reason])).toEqual([
      ['10T-A', 'Line work'],
      ['10T-B', 'Line work'],
    ]);
  });

  it('parses production-unit outages and the withdrawn status, keeping the latest revision per document', async () => {
    const rev1 = outageDoc('SYNTH-P', 1, 'A05', unit('27W-OLD'), '<Reason><code>A95</code></Reason>');
    const rev2 = outageDoc('SYNTH-P', 2, 'A13', unit('27W-NEW'));
    const { adapter, ctx, urls } = setup([
      zipResponse(makeZip([{ name: 'a.xml', text: rev1 }, { name: 'b.xml', text: rev2 }])),
    ]);
    const outages = await adapter.fetchOutages({ ...window, assetKind: 'production' }, ctx);
    expect(urls[0]!.searchParams.get('documentType')).toBe('A77');
    expect(outages.map((o) => [o.revision, o.status, o.assetId, o.reason])).toEqual([
      [1, 'active', '27W-OLD', 'A95'],
      [2, 'withdrawn', '27W-NEW', null],
    ]);
    // The asset id changed between revisions: the stale revision 1 must not survive.
    expect(latestOutageVersions(outages).map((o) => [o.revision, o.assetId])).toEqual([[2, '27W-NEW']]);
  });

  it('pages outage documents with offset 200 while a page is full', async () => {
    const files = (prefix: string, n: number) =>
      Array.from({ length: n }, (_, i) => ({ name: `${prefix}${i}.xml`, text: outageDoc(`${prefix}${i}`, 1, 'A05', unit('27W-U')) }));
    const { adapter, ctx, urls } = setup([zipResponse(makeZip(files('a', 200))), zipResponse(makeZip(files('b', 3)))]);
    const outages = await adapter.fetchOutages({ ...window, assetKind: 'generation' }, ctx);
    expect(urls.map((u) => u.searchParams.get('offset'))).toEqual([null, '200']);
    expect(outages).toHaveLength(203);
  });

  it('turns an acknowledgement inside a ZIP into NoDataError', async () => {
    const { adapter, ctx } = setup([zipResponse(makeZip([{ name: 'ack.xml', text: fixture('ack-no-data.xml') }]))]);
    await expect(adapter.fetchOutages({ ...window, assetKind: 'generation' }, ctx)).rejects.toThrow(NoDataError);
  });

  it('turns a no-data acknowledgement into NoDataError', async () => {
    const { adapter, ctx } = setup([xml(fixture('ack-no-data.xml'))]);
    await expect(
      adapter.fetchOutages({ assetKind: 'production', area: 'CZ', start: T('2025-06-01T00:00Z'), end: T('2025-06-02T00:00Z') }, ctx),
    ).rejects.toThrow(NoDataError);
  });

  it('rejects a document that is not an outage document', async () => {
    const { adapter, ctx } = setup([xml(fixture('flow-physical-cz-de-lu.xml'))]);
    await expect(
      adapter.fetchOutages({ assetKind: 'production', area: 'CZ', start: T('2025-06-01T00:00Z'), end: T('2025-06-02T00:00Z') }, ctx),
    ).rejects.toThrow(ParseError);
  });
});

describe('ZIP reader', () => {
  it('recognises archives and reads stored and deflated entries', () => {
    const bytes = makeZip([
      { name: 'x.xml', text: '<a/>' },
      { name: 'y.xml', text: '<b/>', store: true },
    ]);
    expect(isZip(bytes)).toBe(true);
    expect(isZip(new TextEncoder().encode('<xml/>'))).toBe(false);
    expect(readZip(bytes).map((e) => [e.name, new TextDecoder().decode(e.data)])).toEqual([
      ['x.xml', '<a/>'],
      ['y.xml', '<b/>'],
    ]);
    expect(readZip(makeZip([]))).toEqual([]);
  });

  it('rejects broken, encrypted and unsupported archives', () => {
    expect(() => readZip(new Uint8Array(30))).toThrow(ParseError);
    const encrypted = makeZip([{ name: 'x.xml', text: '<a/>' }]);
    const cd = encrypted.length - 22 - (46 + 5);
    new DataView(encrypted.buffer).setUint16(cd + 8, 1, true);
    expect(() => readZip(encrypted)).toThrow(/encrypted/);
    const method = makeZip([{ name: 'x.xml', text: '<a/>' }]);
    new DataView(method.buffer).setUint16(cd + 10, 12, true);
    expect(() => readZip(method)).toThrow(/method 12/);
    const size = makeZip([{ name: 'x.xml', text: '<a/>', store: true }]);
    new DataView(size.buffer).setUint32(size.length - 22 - (46 + 5) + 24, 99, true);
    expect(() => readZip(size)).toThrow(ParseError);
  });
});

describe('registry', () => {
  it('registers the ENTSO-E adapter with every metric but frequency', () => {
    const registry = createDefaultRegistry();
    expect(registry.list().map((a) => a.id)).toContain('entsoe');
    const metrics = new EntsoeAdapter().capabilities().map((c) => c.metric);
    expect(metrics).toContain('capacity.offeredDayAhead');
    expect(metrics).toContain('congestion.redispatchVolume');
    expect(metrics).not.toContain('frequency');
  });
});
