import { SOURCE_IDS, type SourceId } from '../core/series.js';

/** Static facts about each data source, shown by `gridlens sources`. URLs are listed in docs/sources.md. */
export interface SourceInfo {
  id: SourceId;
  name: string;
  homepage: string;
  /** Environment variable holding the API key, when the source needs one. */
  keyEnv?: string;
}

export const SOURCE_CATALOG: readonly SourceInfo[] = Object.freeze([
  { id: 'entsoe', name: 'ENTSO-E Transparency Platform', homepage: 'https://transparency.entsoe.eu/', keyEnv: 'ENTSOE_API_TOKEN' },
  { id: 'energy-charts', name: 'Energy-Charts (Fraunhofer ISE)', homepage: 'https://api.energy-charts.info/' },
  { id: 'energinet', name: 'Energinet Energi Data Service', homepage: 'https://www.energidataservice.dk/' },
  { id: 'neso', name: 'NESO Data Portal', homepage: 'https://www.neso.energy/data-portal' },
  { id: 'odre', name: 'ODRÉ (RTE open data)', homepage: 'https://odre.opendatasoft.com/' },
  { id: 'fingrid', name: 'Fingrid Open Data', homepage: 'https://data.fingrid.fi/', keyEnv: 'FINGRID_API_KEY' },
].map((s) => Object.freeze(s as SourceInfo)));

export function getSourceInfo(id: SourceId): SourceInfo {
  const info = SOURCE_CATALOG.find((s) => s.id === id);
  if (!info) throw new Error(`No catalog entry for source '${id}'.`);
  return info;
}

// Keep the catalog and SOURCE_IDS in step.
if (
  SOURCE_CATALOG.length !== SOURCE_IDS.length ||
  !SOURCE_IDS.every((id) => SOURCE_CATALOG.some((s) => s.id === id))
) {
  throw new Error('SOURCE_CATALOG and SOURCE_IDS are out of step.');
}
