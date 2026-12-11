/**
 * The client-side licence gate (design §4.4). The dashboard shows only series whose licence allows redistribution,
 * whatever the export claims about itself: a manifest marked `public` is checked series by series, and every series
 * file is checked again when it is loaded. The decision is the library's `isRedistributable`, nothing else.
 */
import { isRedistributable, type Licence } from '../../../src/core/licence.js';
import { ExportError, type ParsedSeries, type SeriesMeta } from './parse.js';

export interface GateResult {
  visible: SeriesMeta[];
  hidden: SeriesMeta[];
}

export function isSeriesAllowed(meta: Pick<SeriesMeta, 'licence'>): boolean {
  return isRedistributable([meta.licence]);
}

/** Splits the manifest's series into those the dashboard may show and those it must hide. */
export function gateSeries(series: readonly SeriesMeta[]): GateResult {
  const visible: SeriesMeta[] = [];
  const hidden: SeriesMeta[] = [];
  for (const s of series) (isSeriesAllowed(s) ? visible : hidden).push(s);
  return { visible, hidden };
}

/**
 * Checks a loaded series file: both the manifest entry and the file's own licence must allow redistribution. Throws
 * `ExportError('licence')` otherwise, so the values never reach a chart.
 */
export function assertSeriesAllowed(manifestEntry: SeriesMeta, loaded: ParsedSeries): void {
  if (!isRedistributable([manifestEntry.licence, loaded.meta.licence, loaded.fileLicence])) {
    throw new ExportError(
      'licence',
      `Series ${manifestEntry.key} has licence ${loaded.fileLicence.id}, which does not allow redistribution; it is not shown.`,
    );
  }
}

export interface Attribution {
  licence: Licence;
  sources: string[];
}

/** One entry per distinct licence of the given series, with the sources that use it, for the attribution footer. */
export function attributions(series: readonly SeriesMeta[]): Attribution[] {
  const byId = new Map<string, Attribution>();
  for (const s of series) {
    if (!isSeriesAllowed(s)) continue;
    const id = `${s.licence.id}\u0000${s.licence.attribution}`;
    let entry = byId.get(id);
    if (entry === undefined) {
      entry = { licence: s.licence, sources: [] };
      byId.set(id, entry);
    }
    if (!entry.sources.includes(s.source)) entry.sources.push(s.source);
  }
  return [...byId.values()]
    .map((a) => ({ ...a, sources: a.sources.sort() }))
    .sort((a, b) => a.licence.attribution.localeCompare(b.licence.attribution));
}
