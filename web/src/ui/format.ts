/** Number and text formatting for the UI. */

const ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

/** Escapes text for HTML. Every value that comes from an export goes through this before it reaches innerHTML. */
export function esc(value: unknown): string {
  return String(value).replace(/[&<>"']/g, (c) => ESCAPES[c]!);
}

const formatters = new Map<string, Intl.NumberFormat>();

const axisFormat = new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 });

/** An axis tick: no padded decimals, so a scale reads 150, 120, 90, 60 rather than 120 next to 90.0. */
export function fmtAxis(value: number): string {
  const out = axisFormat.format(value);
  return out === '-0' ? '0' : out;
}

/** A number with thin grouping. Without `decimals`, small values keep up to two decimals and large ones none. */
export function fmtNum(value: number, decimals?: number): string {
  const d = decimals ?? (Math.abs(value) >= 100 ? 0 : Math.abs(value) >= 10 ? 1 : 2);
  const key = String(d);
  let f = formatters.get(key);
  if (f === undefined) {
    f = new Intl.NumberFormat('en-GB', { minimumFractionDigits: d, maximumFractionDigits: d });
    formatters.set(key, f);
  }
  // Avoid "-0".
  const out = f.format(value);
  return /^-0(\.0+)?$/.test(out) ? out.slice(1) : out;
}

/** Energy in MWh shown in the largest unit that keeps a readable number. */
export function fmtEnergy(mwh: number): { value: string; unit: string } {
  const a = Math.abs(mwh);
  if (a >= 1_000_000) return { value: fmtNum(mwh / 1_000_000, 2), unit: 'TWh' };
  if (a >= 1000) return { value: fmtNum(mwh / 1000, 1), unit: 'GWh' };
  return { value: fmtNum(mwh, 0), unit: 'MWh' };
}

export function fmtPct(share: number, decimals = 0): string {
  return `${fmtNum(share * 100, decimals)} %`;
}
