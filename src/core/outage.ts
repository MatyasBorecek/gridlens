import type { Licence } from './licence.js';
import type { SourceId } from './series.js';

/**
 * Outages are events, not series (design §4.3). Terms follow the public ENTSO-E outage document
 * (`Unavailability_MarketDocument`, IEC 62325-451-6); see docs/sources.md.
 */

/** What is unavailable: transmission infrastructure, a generation unit or a production unit. */
export type OutageAssetKind = 'transmission' | 'generation' | 'production';

/** ENTSO-E businessType A53 (planned maintenance) or A54 (unplanned, forced). */
export type OutageKind = 'planned' | 'forced';

/** ENTSO-E docStatus A05 (active), A09 (cancelled) or A13 (withdrawn). */
export type OutageStatus = 'active' | 'cancelled' | 'withdrawn';

export interface Outage {
  source: SourceId;
  assetKind: OutageAssetKind;
  /** Zone code of the bidding zone, or the `from` side of a transmission outage. A raw EIC when the zone is unknown. */
  area: string;
  /** Only for transmission outages: the `to` side of the border. */
  areaTo?: string;
  kind: OutageKind;
  status: OutageStatus;
  /** UTC epoch ms, half-open `[start, end)`. */
  start: number;
  end: number;
  /** Id of the outage document; every update of the same outage keeps the id and raises `revision`. */
  documentId: string;
  revision: number;
  /** When the source created this revision, UTC epoch ms; `null` when not published. */
  createdAt: number | null;
  assetId: string | null;
  assetName: string | null;
  /** ENTSO-E asset or production type (B01..B25 for units, B21..B24 for transmission assets). */
  psrType: string | null;
  /** Installed capacity of the unit in MW, when published (generation and production units). */
  nominalMw: number | null;
  /** Lowest available capacity during the outage in MW, as published. */
  availableMw: number | null;
  /** `nominalMw - availableMw`, never negative; `null` when either is missing. */
  unavailableMw: number | null;
  /** Reason text or code, as published. */
  reason: string | null;
  licence: Licence;
}

/**
 * Keeps only the latest revision of every outage: per `documentId`, all records of the highest `revision` (a
 * revision can list several assets or windows, and a later one can drop or change them). Input order does not
 * matter; the result is sorted by `start`, then `documentId`.
 */
export function latestOutageVersions(outages: readonly Outage[]): Outage[] {
  const latest = new Map<string, number>();
  for (const o of outages) latest.set(o.documentId, Math.max(latest.get(o.documentId) ?? -Infinity, o.revision));
  return outages
    .filter((o) => o.revision === latest.get(o.documentId))
    .sort((a, b) => a.start - b.start || a.documentId.localeCompare(b.documentId));
}
