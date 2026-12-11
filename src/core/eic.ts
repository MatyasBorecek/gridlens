/**
 * Energy Identification Codes (EIC): 16 characters from `0-9`, `A-Z` and `-`, the last one a check character.
 *
 * Check-character algorithm: map `0-9` to 0-9, `A-Z` to 10-35 and `-` to 36; weight the first 15 characters by 16
 * down to 2 and sum; the check value is `36 - ((sum - 1) mod 37)`, mapped back the same way. Confirmed against every
 * code in the zone registry (official ENTSO-E EIC list, see docs/sources.md).
 */

const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-';
const EIC_SHAPE = /^[0-9A-Z-]{16}$/;

/** Check character for the first 15 characters of an EIC. Throws `RangeError` on bad input. */
export function eicCheckChar(first15: string): string {
  if (!/^[0-9A-Z-]{15}$/.test(first15)) {
    throw new RangeError(`Expected 15 characters from 0-9, A-Z and '-', got "${first15}"`);
  }
  let sum = 0;
  for (let i = 0; i < 15; i++) sum += ALPHABET.indexOf(first15[i] as string) * (16 - i);
  const value = 36 - ((((sum - 1) % 37) + 37) % 37);
  return ALPHABET[value] as string;
}

/** True when `code` has the EIC shape and a correct check character. */
export function isValidEic(code: string): boolean {
  if (!EIC_SHAPE.test(code)) return false;
  return eicCheckChar(code.slice(0, 15)) === code[15];
}
