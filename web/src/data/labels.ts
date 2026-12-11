/** Display names and colours. psrType codes follow ENTSO-E (B01..B25, see docs/sources.md). */

export interface PsrStyle {
  code: string;
  name: string;
  color: string;
  renewable: boolean;
}

/** Stacking order bottom to top: baseload first, variable renewables on top. */
const PSR_LIST: PsrStyle[] = [
  { code: 'B14', name: 'Nuclear', color: '#9b6bd8', renewable: false },
  { code: 'B02', name: 'Lignite', color: '#8a5a3c', renewable: false },
  { code: 'B07', name: 'Oil shale', color: '#6f4e37', renewable: false },
  { code: 'B08', name: 'Peat', color: '#a0785a', renewable: false },
  { code: 'B05', name: 'Hard coal', color: '#57534e', renewable: false },
  { code: 'B03', name: 'Coal-derived gas', color: '#78716c', renewable: false },
  { code: 'B04', name: 'Gas', color: '#f08c3a', renewable: false },
  { code: 'B06', name: 'Oil', color: '#b4413c', renewable: false },
  { code: 'B17', name: 'Waste', color: '#9ca3af', renewable: false },
  { code: 'B01', name: 'Biomass', color: '#6b9e3a', renewable: true },
  { code: 'B09', name: 'Geothermal', color: '#c2577a', renewable: true },
  { code: 'B11', name: 'Hydro run-of-river', color: '#3b8fd1', renewable: true },
  { code: 'B12', name: 'Hydro reservoir', color: '#2f5fb3', renewable: true },
  { code: 'B13', name: 'Marine', color: '#1f9bb0', renewable: true },
  { code: 'B10', name: 'Hydro pumped storage', color: '#5aa8c8', renewable: false },
  { code: 'B25', name: 'Energy storage', color: '#7c8fd6', renewable: false },
  { code: 'B15', name: 'Other renewables', color: '#4fb37c', renewable: true },
  { code: 'B18', name: 'Wind offshore', color: '#17847b', renewable: true },
  { code: 'B19', name: 'Wind onshore', color: '#3cc0ae', renewable: true },
  { code: 'B16', name: 'Solar', color: '#f2c335', renewable: true },
  { code: 'B20', name: 'Other', color: '#a3aab8', renewable: false },
  { code: 'B21', name: 'AC link', color: '#b8bec9', renewable: false },
  { code: 'B22', name: 'DC link', color: '#c4c9d2', renewable: false },
  { code: 'B23', name: 'Substation', color: '#ced2d9', renewable: false },
  { code: 'B24', name: 'Transformer', color: '#d6d9df', renewable: false },
];

const PSR = new Map(PSR_LIST.map((p, i) => [p.code, { ...p, order: i }]));

export function psrStyle(code: string | undefined): PsrStyle & { order: number } {
  return PSR.get(code ?? '') ?? { code: code ?? '', name: code ? `Type ${code}` : 'Total', color: '#94a3b8', renewable: false, order: 999 };
}

export const SOURCE_NAMES: Readonly<Record<string, string>> = {
  'energy-charts': 'Energy-Charts',
  energinet: 'Energinet',
  neso: 'NESO',
  odre: 'ODRÉ',
  fingrid: 'Fingrid',
  entsoe: 'ENTSO-E',
  jao: 'JAO',
};

export function sourceName(id: string): string {
  return SOURCE_NAMES[id] ?? id;
}

export const METRIC_NAMES: Readonly<Record<string, string>> = {
  'price.dayAhead': 'Day-ahead price',
  'load.actual': 'Actual load',
  'load.forecastDayAhead': 'Day-ahead load forecast',
  'generation.actual': 'Generation',
  'generation.forecastWindSolar': 'Wind and solar forecast',
  'capacity.installed': 'Installed capacity',
  'flow.physical': 'Physical flow',
  'exchange.scheduled': 'Scheduled exchange',
  frequency: 'Frequency',
};

export function metricName(id: string): string {
  return METRIC_NAMES[id] ?? id;
}

/**
 * Categorical slots in a fixed order (validated for colour-vision deficiency on adjacent pairs), one set per theme.
 * Assigned by role, never cycled.
 */
export const SERIES_PALETTE = {
  light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17', '#6a4ce2', '#ec4647'],
  dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'],
} as const;

/** Sequential blue ramp, light to dark, for magnitudes (price heat map, tile map). */
export const SEQUENTIAL_BLUE = ['#cce3fd', '#9dc8f7', '#6aabf1', '#338ced', '#2370cd', '#1757ac', '#0e3d7e'] as const;
