import { LicenceError } from './errors.js';

/** Licence of a series (design §4.4). */
export interface Licence {
  /** Short id, e.g. `CC-BY-4.0`, `ENTSOE-TP`, `RESTRICTED`. */
  id: string;
  /** Text to show next to the data. */
  attribution: string;
  url?: string;
  /** May gridlens publish the values (dashboard, exports for the web)? */
  redistributable: boolean;
}

/** Used when the licence of a series is not known. Unknown means not redistributable. */
export const UNKNOWN_LICENCE: Licence = Object.freeze({
  id: 'RESTRICTED',
  attribution: 'Licence unknown; not for redistribution',
  redistributable: false,
});

/**
 * ENTSO-E Transparency Platform data. Not redistributable until the official terms of use are verified (design
 * §4.4, docs/sources.md).
 */
export const ENTSOE_TP_LICENCE: Licence = Object.freeze({
  id: 'ENTSOE-TP',
  attribution: 'ENTSO-E Transparency Platform',
  url: 'https://transparency.entsoe.eu/',
  redistributable: false,
});

/**
 * The licence gate (design §4.4): whether data under every one of `licences` may be published. An empty set is not
 * redistributable, because nothing shows that it may be. Public exports and the dashboard decide with this function
 * only.
 */
export function isRedistributable(licences: Iterable<Licence>): boolean {
  let any = false;
  for (const l of licences) {
    if (l.redistributable !== true) return false;
    any = true;
  }
  return any;
}

/** Throws `LicenceError` unless the licence allows redistribution. `label` names the data in the message. */
export function assertRedistributable(licence: Licence, label = 'series'): void {
  if (!isRedistributable([licence])) {
    throw new LicenceError(`${label} has licence ${licence.id}, which does not allow redistribution`);
  }
}
