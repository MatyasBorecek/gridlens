import { deliveryDay, localToUtc, parseIsoDate, parseInstant } from './time.js';

/**
 * Zone registry (design §4.5): bidding zones with their EIC codes. Every value comes from a public source listed in
 * docs/sources.md: EIC codes from the official ENTSO-E EIC list, time zones and borders cross-checked with
 * entsoe-py, synchronous areas and their history from ENTSO-E announcements. Facts that could not be verified are
 * left out rather than guessed.
 */

export const SYNC_AREAS = ['CE', 'NORDIC', 'GB', 'IE', 'BALTIC', 'ISOLATED'] as const;

export type SyncArea = (typeof SYNC_AREAS)[number];

export function isSyncArea(value: unknown): value is SyncArea {
  return typeof value === 'string' && (SYNC_AREAS as readonly string[]).includes(value);
}

/**
 * Membership of a synchronous area over time. `from` is inclusive and `to` exclusive; each is an ISO date (start of
 * that day in the zone's time zone) or an ISO instant when the exact time is known. A missing bound is open.
 */
export interface SyncAreaPeriod {
  syncArea: SyncArea;
  from?: string;
  to?: string;
}

export interface Zone {
  /** Short code used throughout gridlens, e.g. `CZ`, `DE-LU`, `SE3`, `IT-NORD`. */
  code: string;
  name: string;
  /** 16-character EIC code of the bidding zone. */
  eic: string;
  /** ISO 3166-1 alpha-2 codes of the countries the zone covers. */
  countries: readonly string[];
  /** IANA time zone, for display only; market data follows the CET delivery day. */
  timeZone: string;
  /** Synchronous area today (or on the last day the zone existed). */
  syncArea: SyncArea;
  /** Dated synchronous-area membership, when it changed or when it is only known from a date on. */
  syncAreaHistory?: readonly SyncAreaPeriod[];
  /** First delivery day of the zone (ISO date, CET), when verified. */
  validFrom?: string;
  /** First delivery day without the zone (exclusive), when it no longer exists. */
  validTo?: string;
  notes?: string;
}

const BALTIC_TO_CE = '2025-02-09T12:05:00Z'; // 14:05 EET, ENTSO-E announcement of 9 Feb 2025
const BALTIC_HISTORY: readonly SyncAreaPeriod[] = [
  { syncArea: 'BALTIC', to: BALTIC_TO_CE },
  { syncArea: 'CE', from: BALTIC_TO_CE },
];
const UA_MD_HISTORY: readonly SyncAreaPeriod[] = [{ syncArea: 'CE', from: '2022-03-16' }];
const UA_MD_NOTE = 'Synchronised with Continental Europe since 16 Mar 2022; earlier membership is not recorded.';

function z(
  code: string,
  name: string,
  eic: string,
  countries: string[],
  timeZone: string,
  syncArea: SyncArea,
  extra: Partial<Pick<Zone, 'syncAreaHistory' | 'validFrom' | 'validTo' | 'notes'>> = {},
): Zone {
  return Object.freeze({ code, name, eic, countries: Object.freeze(countries), timeZone, syncArea, ...extra });
}

export const ZONES: readonly Zone[] = Object.freeze([
  z('AL', 'Albania', '10YAL-KESH-----5', ['AL'], 'Europe/Tirane', 'CE'),
  z('AT', 'Austria', '10YAT-APG------L', ['AT'], 'Europe/Vienna', 'CE', {
    validFrom: '2018-10-01',
    notes: 'Own bidding zone since the DE-AT-LU split; before that part of DE-AT-LU.',
  }),
  z('BA', 'Bosnia and Herzegovina', '10YBA-JPCC-----D', ['BA'], 'Europe/Sarajevo', 'CE'),
  z('BE', 'Belgium', '10YBE----------2', ['BE'], 'Europe/Brussels', 'CE'),
  z('BG', 'Bulgaria', '10YCA-BULGARIA-R', ['BG'], 'Europe/Sofia', 'CE'),
  z('CH', 'Switzerland', '10YCH-SWISSGRIDZ', ['CH'], 'Europe/Zurich', 'CE'),
  z('CZ', 'Czechia', '10YCZ-CEPS-----N', ['CZ'], 'Europe/Prague', 'CE'),
  z('DE-LU', 'Germany-Luxembourg', '10Y1001A1001A82H', ['DE', 'LU'], 'Europe/Berlin', 'CE', {
    validFrom: '2018-10-01',
  }),
  z('DE-AT-LU', 'Germany-Austria-Luxembourg', '10Y1001A1001A63L', ['DE', 'AT', 'LU'], 'Europe/Berlin', 'CE', {
    validTo: '2018-10-01',
    notes: 'Split into DE-LU and AT; 1 Oct 2018 was the first delivery day of the new zones.',
  }),
  z('DK1', 'Denmark West', '10YDK-1--------W', ['DK'], 'Europe/Copenhagen', 'CE'),
  z('DK2', 'Denmark East', '10YDK-2--------M', ['DK'], 'Europe/Copenhagen', 'NORDIC'),
  z('EE', 'Estonia', '10Y1001A1001A39I', ['EE'], 'Europe/Tallinn', 'CE', { syncAreaHistory: BALTIC_HISTORY }),
  z('ES', 'Spain', '10YES-REE------0', ['ES'], 'Europe/Madrid', 'CE'),
  z('FI', 'Finland', '10YFI-1--------U', ['FI'], 'Europe/Helsinki', 'NORDIC'),
  z('FR', 'France', '10YFR-RTE------C', ['FR'], 'Europe/Paris', 'CE'),
  z('GB', 'Great Britain', '10YGB----------A', ['GB'], 'Europe/London', 'GB'),
  z('GR', 'Greece', '10YGR-HTSO-----Y', ['GR'], 'Europe/Athens', 'CE'),
  z('HR', 'Croatia', '10YHR-HEP------M', ['HR'], 'Europe/Zagreb', 'CE'),
  z('HU', 'Hungary', '10YHU-MAVIR----U', ['HU'], 'Europe/Budapest', 'CE'),
  z('IE-SEM', 'Ireland and Northern Ireland (SEM)', '10Y1001A1001A59C', ['IE', 'GB'], 'Europe/Dublin', 'IE'),
  z('IT-NORD', 'Italy North', '10Y1001A1001A73I', ['IT'], 'Europe/Rome', 'CE'),
  z('IT-CNOR', 'Italy Centre-North', '10Y1001A1001A70O', ['IT'], 'Europe/Rome', 'CE'),
  z('IT-CSUD', 'Italy Centre-South', '10Y1001A1001A71M', ['IT'], 'Europe/Rome', 'CE'),
  z('IT-SUD', 'Italy South', '10Y1001A1001A788', ['IT'], 'Europe/Rome', 'CE'),
  z('IT-CALA', 'Italy Calabria', '10Y1001C--00096J', ['IT'], 'Europe/Rome', 'CE'),
  z('IT-SICI', 'Italy Sicily', '10Y1001A1001A75E', ['IT'], 'Europe/Rome', 'CE'),
  z('IT-SARD', 'Italy Sardinia', '10Y1001A1001A74G', ['IT'], 'Europe/Rome', 'CE'),
  z('LT', 'Lithuania', '10YLT-1001A0008Q', ['LT'], 'Europe/Vilnius', 'CE', { syncAreaHistory: BALTIC_HISTORY }),
  z('LV', 'Latvia', '10YLV-1001A00074', ['LV'], 'Europe/Riga', 'CE', { syncAreaHistory: BALTIC_HISTORY }),
  z('MD', 'Moldova', '10Y1001A1001A990', ['MD'], 'Europe/Chisinau', 'CE', {
    syncAreaHistory: UA_MD_HISTORY,
    notes: UA_MD_NOTE,
  }),
  z('ME', 'Montenegro', '10YCS-CG-TSO---S', ['ME'], 'Europe/Podgorica', 'CE'),
  z('MK', 'North Macedonia', '10YMK-MEPSO----8', ['MK'], 'Europe/Skopje', 'CE'),
  z('NL', 'Netherlands', '10YNL----------L', ['NL'], 'Europe/Amsterdam', 'CE'),
  z('NO1', 'Norway NO1', '10YNO-1--------2', ['NO'], 'Europe/Oslo', 'NORDIC'),
  z('NO2', 'Norway NO2', '10YNO-2--------T', ['NO'], 'Europe/Oslo', 'NORDIC'),
  z('NO3', 'Norway NO3', '10YNO-3--------J', ['NO'], 'Europe/Oslo', 'NORDIC'),
  z('NO4', 'Norway NO4', '10YNO-4--------9', ['NO'], 'Europe/Oslo', 'NORDIC'),
  z('NO5', 'Norway NO5', '10Y1001A1001A48H', ['NO'], 'Europe/Oslo', 'NORDIC'),
  z('PL', 'Poland', '10YPL-AREA-----S', ['PL'], 'Europe/Warsaw', 'CE'),
  z('PT', 'Portugal', '10YPT-REN------W', ['PT'], 'Europe/Lisbon', 'CE'),
  z('RO', 'Romania', '10YRO-TEL------P', ['RO'], 'Europe/Bucharest', 'CE'),
  z('RS', 'Serbia', '10YCS-SERBIATSOV', ['RS'], 'Europe/Belgrade', 'CE'),
  z('SE1', 'Sweden SE1', '10Y1001A1001A44P', ['SE'], 'Europe/Stockholm', 'NORDIC'),
  z('SE2', 'Sweden SE2', '10Y1001A1001A45N', ['SE'], 'Europe/Stockholm', 'NORDIC'),
  z('SE3', 'Sweden SE3', '10Y1001A1001A46L', ['SE'], 'Europe/Stockholm', 'NORDIC'),
  z('SE4', 'Sweden SE4', '10Y1001A1001A47J', ['SE'], 'Europe/Stockholm', 'NORDIC'),
  z('SI', 'Slovenia', '10YSI-ELES-----O', ['SI'], 'Europe/Ljubljana', 'CE'),
  z('SK', 'Slovakia', '10YSK-SEPS-----K', ['SK'], 'Europe/Bratislava', 'CE'),
  z('UA-IPS', 'Ukraine (IPS)', '10Y1001C--000182', ['UA'], 'Europe/Kyiv', 'CE', {
    syncAreaHistory: UA_MD_HISTORY,
    notes: UA_MD_NOTE,
  }),
]);

/**
 * Pairs of neighbouring zones with cross-border flows, from entsoe-py's NEIGHBOURS map filtered to this registry
 * (see docs/sources.md). Each pair is listed once; borders of UA-IPS are not recorded yet.
 */
export const BORDERS: readonly (readonly [string, string])[] = Object.freeze(
  (
    [
      ['BE', 'NL'], ['BE', 'FR'], ['BE', 'GB'], ['BE', 'DE-LU'],
      ['NL', 'DE-LU'], ['NL', 'GB'], ['NL', 'NO2'], ['NL', 'DK1'],
      ['FR', 'CH'], ['FR', 'DE-LU'], ['FR', 'ES'], ['FR', 'GB'], ['FR', 'IT-NORD'],
      ['CH', 'AT'], ['CH', 'DE-LU'], ['CH', 'IT-NORD'],
      ['AT', 'CZ'], ['AT', 'DE-LU'], ['AT', 'HU'], ['AT', 'IT-NORD'], ['AT', 'SI'],
      ['CZ', 'DE-LU'], ['CZ', 'PL'], ['CZ', 'SK'],
      ['GB', 'IE-SEM'], ['GB', 'NO2'], ['GB', 'DK1'],
      ['NO2', 'DE-LU'], ['NO2', 'DK1'], ['NO2', 'NO1'], ['NO2', 'NO5'],
      ['HU', 'HR'], ['HU', 'RO'], ['HU', 'RS'], ['HU', 'SI'], ['HU', 'SK'],
      ['IT-NORD', 'SI'], ['IT-NORD', 'IT-CNOR'],
      ['ES', 'PT'], ['SI', 'HR'],
      ['RS', 'AL'], ['RS', 'BA'], ['RS', 'BG'], ['RS', 'HR'], ['RS', 'ME'], ['RS', 'MK'], ['RS', 'RO'],
      ['PL', 'LT'], ['PL', 'SE4'], ['PL', 'SK'], ['PL', 'DE-LU'],
      ['ME', 'AL'], ['ME', 'BA'],
      ['DK1', 'DE-LU'], ['DK1', 'DK2'], ['DK1', 'SE3'],
      ['RO', 'BG'], ['RO', 'MD'],
      ['LT', 'LV'], ['LT', 'SE4'],
      ['BG', 'GR'], ['BG', 'MK'],
      ['SE3', 'FI'], ['SE3', 'NO1'], ['SE3', 'SE2'], ['SE3', 'SE4'],
      ['LV', 'EE'], ['BA', 'HR'],
      ['NO1', 'NO3'], ['NO1', 'NO5'],
      ['SE4', 'DE-LU'], ['SE4', 'DK2'],
      ['NO5', 'NO3'], ['EE', 'FI'], ['DK2', 'DE-LU'],
      ['FI', 'NO4'], ['FI', 'SE1'],
      ['NO4', 'SE2'], ['NO4', 'NO3'], ['NO4', 'SE1'],
      ['SE1', 'SE2'], ['SE2', 'NO3'],
      ['GR', 'AL'], ['MK', 'GR'],
      ['IT-SUD', 'IT-CSUD'], ['IT-SUD', 'IT-CALA'], ['IT-CSUD', 'IT-CNOR'], ['IT-CSUD', 'IT-SARD'],
      ['IT-CNOR', 'IT-SARD'], ['IT-SICI', 'IT-CALA'],
    ] as const
  ).map((pair) => Object.freeze([pair[0], pair[1]] as const)),
);

const byCode = new Map(ZONES.map((zone) => [zone.code, zone]));
const byEic = new Map(ZONES.map((zone) => [zone.eic, zone]));

/** Zone by code, case-insensitive; `undefined` when unknown. */
export function getZone(code: string): Zone | undefined {
  return byCode.get(code.toUpperCase());
}

/** Zone by EIC code; `undefined` when unknown. */
export function findZoneByEic(eic: string): Zone | undefined {
  return byEic.get(eic.toUpperCase());
}

/** Instant of a history bound: an ISO instant, or an ISO date meaning local midnight in `timeZone`. */
function boundToInstant(bound: string, timeZone: string): number {
  if (bound.includes('T')) return parseInstant(bound);
  const { year, month, day } = parseIsoDate(bound);
  return localToUtc({ year, month, day, hour: 0, minute: 0, second: 0, millisecond: 0 }, timeZone);
}

/**
 * Synchronous area of a zone at instant `at`. Without history the current area is returned. With history,
 * `undefined` means membership at that time is not recorded.
 */
export function syncAreaAt(zone: Zone, at: number): SyncArea | undefined {
  if (zone.syncAreaHistory === undefined) return zone.syncArea;
  for (const p of zone.syncAreaHistory) {
    const from = p.from === undefined ? -Infinity : boundToInstant(p.from, zone.timeZone);
    const to = p.to === undefined ? Infinity : boundToInstant(p.to, zone.timeZone);
    if (at >= from && at < to) return p.syncArea;
  }
  return undefined;
}

/** True when the zone existed at instant `at`. `validFrom` and `validTo` are CET delivery days. */
export function isZoneValidAt(zone: Zone, at: number): boolean {
  if (zone.validFrom !== undefined && at < deliveryDay(zone.validFrom).start) return false;
  if (zone.validTo !== undefined && at >= deliveryDay(zone.validTo).start) return false;
  return true;
}

export interface ListZonesOptions {
  /** ISO 3166-1 alpha-2 country code; matches any zone that covers the country. */
  country?: string;
  /** Current synchronous area, or the one at `at` when `at` is given. */
  syncArea?: SyncArea;
  /** Instant: only zones that existed then, with their synchronous area at that time. */
  at?: number;
  /** Include zones that no longer exist. Ignored when `at` is given. */
  includeHistorical?: boolean;
}

/** Zones matching the filters, in registry order. By default only zones that exist today. */
export function listZones(options: ListZonesOptions = {}): Zone[] {
  const country = options.country?.toUpperCase();
  return ZONES.filter((zone) => {
    if (options.at !== undefined) {
      if (!isZoneValidAt(zone, options.at)) return false;
    } else if (options.includeHistorical !== true && zone.validTo !== undefined) {
      return false;
    }
    if (country !== undefined && !zone.countries.includes(country)) return false;
    if (options.syncArea !== undefined) {
      const area = options.at !== undefined ? syncAreaAt(zone, options.at) : zone.syncArea;
      if (area !== options.syncArea) return false;
    }
    return true;
  });
}

/** Codes of the zones that share a border with `code`, sorted. */
export function neighbours(code: string): string[] {
  const c = code.toUpperCase();
  const out = new Set<string>();
  for (const [a, b] of BORDERS) {
    if (a === c) out.add(b);
    else if (b === c) out.add(a);
  }
  return [...out].sort();
}
