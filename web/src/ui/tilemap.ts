/**
 * A schematic tile map of bidding zones: one square per zone on a hand-placed grid that keeps rough geographic
 * neighbourhoods. No map geometry is used, so there is no geometry licence to honour.
 */
import { SEQUENTIAL_BLUE } from '../data/labels.js';
import { esc, fmtNum } from './format.js';

/** Grid position (column, row) of every zone on the tile map. */
export const TILE_GRID: Readonly<Record<string, readonly [number, number]>> = {
  FI: [6, 0], NO4: [4, 0], SE1: [5, 0],
  NO3: [3, 1], SE2: [5, 1], EE: [6, 1],
  NO5: [2, 2], NO1: [3, 2], SE3: [5, 2], LV: [6, 2],
  NO2: [2, 3], DK1: [3, 3], DK2: [4, 3], SE4: [5, 3], LT: [6, 3],
  'IE-SEM': [0, 4], GB: [1, 4], NL: [3, 4], 'DE-LU': [4, 4], PL: [5, 4],
  FR: [2, 5], BE: [3, 5], CZ: [4, 5], SK: [5, 5], 'UA-IPS': [6, 5], MD: [7, 5],
  PT: [0, 6], ES: [1, 6], CH: [3, 6], AT: [4, 6], HU: [5, 6], RO: [6, 6],
  'IT-NORD': [3, 7], SI: [4, 7], HR: [5, 7], RS: [6, 7], BG: [7, 7],
  'IT-SARD': [2, 8], 'IT-CNOR': [3, 8], BA: [5, 8], ME: [6, 8], MK: [7, 8],
  'IT-CSUD': [3, 9], 'IT-SUD': [4, 9], AL: [6, 9], GR: [7, 9],
  'IT-CALA': [4, 10], 'IT-SICI': [4, 11],
};

const CELL = 50;
const GAP = 4;
const COLS = 8;
const ROWS = 12;

/** Short tile label: Italian zones lose their prefix, the rest keep their code. */
function tileLabel(code: string): string {
  if (code.startsWith('IT-')) return code.slice(3);
  if (code === 'IE-SEM') return 'IE';
  if (code === 'UA-IPS') return 'UA';
  if (code === 'DE-LU') return 'DE';
  return code;
}

function hexToRgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** Colour on the sequential ramp for a share in [0, 1]. */
export function rampColor(share: number): string {
  const steps = SEQUENTIAL_BLUE;
  const x = Math.min(1, Math.max(0, share)) * (steps.length - 1);
  const i = Math.min(steps.length - 2, Math.floor(x));
  const f = x - i;
  const a = hexToRgb(steps[i]!);
  const b = hexToRgb(steps[i + 1]!);
  const c = a.map((v, k) => Math.round(v + (b[k]! - v) * f));
  return `#${c.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
}

export interface TileMapInput {
  selected: string;
  /** Zones with any redistributable data. */
  withData: ReadonlySet<string>;
  /** Mean day-ahead price per zone in the selected period. */
  prices: ReadonlyMap<string, number>;
  unit: string;
  dark: boolean;
}

/** Price scale of the map: from the lowest to the highest zone mean, never empty. */
export function priceScale(prices: ReadonlyMap<string, number>): { min: number; max: number } | undefined {
  const values = [...prices.values()];
  if (values.length === 0) return undefined;
  const min = Math.min(...values);
  const max = Math.max(...values);
  return max - min < 1e-9 ? { min: min - 1, max: max + 1 } : { min, max };
}

export function tileMapSvg(input: TileMapInput): string {
  const scale = priceScale(input.prices);
  const w = COLS * CELL;
  const h = ROWS * CELL;
  const tiles: string[] = [];
  for (const [code, [col, row]] of Object.entries(TILE_GRID)) {
    const x = col * CELL + GAP / 2;
    const y = row * CELL + GAP / 2;
    const size = CELL - GAP;
    const price = input.prices.get(code);
    const has = input.withData.has(code);
    const selected = code === input.selected;
    let fill: string;
    let text: string;
    let cls = 'tile';
    if (price !== undefined && scale !== undefined) {
      const share = (price - scale.min) / (scale.max - scale.min);
      fill = rampColor(share);
      text = share > 0.45 ? '#ffffff' : '#0b2547';
    } else if (has) {
      fill = input.dark ? '#2a313c' : '#e3e8ef';
      text = input.dark ? '#d5dae2' : '#33404f';
    } else {
      fill = 'transparent';
      text = input.dark ? '#4b5361' : '#aab2bd';
      cls += ' tile-empty';
    }
    const title = price !== undefined ? `${code}: mean day-ahead price ${fmtNum(price, 2)} ${input.unit}` : has ? `${code}: no price in this period` : `${code}: no data in this export`;
    tiles.push(
      `<g class="${cls}" data-zone="${esc(code)}" role="button" tabindex="${has ? 0 : -1}" aria-label="${esc(title)}" aria-pressed="${selected}"${has ? '' : ' aria-disabled="true"'}>` +
        `<title>${esc(title)}</title>` +
        `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="7" fill="${fill}" class="tile-bg${has ? '' : ' tile-dashed'}"/>` +
        (selected ? `<rect x="${x - 1.5}" y="${y - 1.5}" width="${size + 3}" height="${size + 3}" rx="8.5" fill="none" class="tile-ring"/>` : '') +
        `<text x="${x + size / 2}" y="${y + size / 2 + (price !== undefined ? -3 : 4)}" text-anchor="middle" fill="${text}" class="tile-code">${esc(tileLabel(code))}</text>` +
        (price !== undefined ? `<text x="${x + size / 2}" y="${y + size / 2 + 11}" text-anchor="middle" fill="${text}" class="tile-value">${esc(fmtNum(price, 0))}</text>` : '') +
        `</g>`,
    );
  }
  return `<svg viewBox="-2 -2 ${w + 4} ${h + 4}" class="tilemap" role="group" aria-label="Bidding zones, coloured by mean day-ahead price">${tiles.join('')}</svg>`;
}

/** The colour legend under the map. */
export function tileLegend(prices: ReadonlyMap<string, number>, unit: string): string {
  const scale = priceScale(prices);
  if (scale === undefined) return '<p class="t-3 text-xs">No day-ahead prices in this period.</p>';
  const stops = SEQUENTIAL_BLUE.map((c, i) => `${c} ${Math.round((100 * i) / (SEQUENTIAL_BLUE.length - 1))}%`).join(',');
  return (
    `<div class="flex items-center gap-2 text-xs t-2">` +
    `<span class="tabular-nums">${esc(fmtNum(scale.min, 0))}</span>` +
    `<span class="h-2 flex-1 rounded-full" style="background:linear-gradient(90deg,${stops})"></span>` +
    `<span class="tabular-nums">${esc(fmtNum(scale.max, 0))} ${esc(unit)}</span>` +
    `</div>` +
    `<p class="mt-1.5 text-xs t-3">Mean day-ahead price over the period. Grey: data but no price. Dashed: not in this export.</p>`
  );
}
