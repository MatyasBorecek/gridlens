import { ParseError } from '../../core/errors.js';
import { ENTSOE_TP_LICENCE } from '../../core/licence.js';
import type { Outage, OutageAssetKind, OutageKind, OutageStatus } from '../../core/outage.js';
import { findZoneByEic } from '../../core/zones.js';
import { child, children, expandPeriod, requiredText, text, toInstant, toNumber, type XmlNode } from './xml.js';

/**
 * Outage records from an `Unavailability_MarketDocument` (IEC 62325-451-6, field names as in the public schema and
 * the reference clients linked in docs/sources.md §1.1). One record per TimeSeries, and for transmission outages one
 * per `Asset_RegisteredResource` of the TimeSeries.
 */

const KIND: Record<string, OutageKind> = { A53: 'planned', A54: 'forced' };
const STATUS: Record<string, OutageStatus> = { A05: 'active', A09: 'cancelled', A13: 'withdrawn' };

function areaCode(eic: string): string {
  return findZoneByEic(eic)?.code ?? eic;
}

/** `start_DateAndOrTime.date` plus `.time` (`2025-01-10` and `07:00:00Z`) as UTC epoch ms. */
function dateAndTime(ts: XmlNode, prefix: string, where: string): number | undefined {
  const date = text(ts, `${prefix}.date`);
  if (date === undefined) return undefined;
  let time = text(ts, `${prefix}.time`) ?? '00:00:00Z';
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(time)) time += 'Z';
  return toInstant(`${date}T${time}`, where);
}

function optionalNumber(value: string | undefined, where: string): number | null {
  return value === undefined ? null : toNumber(value, where);
}

export function parseOutageDocument(doc: XmlNode, assetKind: OutageAssetKind): Outage[] {
  const documentId = requiredText(doc, 'mRID', 'Unavailability_MarketDocument');
  const where = `outage document ${documentId}`;
  const revision = toNumber(text(doc, 'revisionNumber') ?? '1', where);
  const created = text(doc, 'createdDateTime');
  const createdAt = created === undefined ? null : toInstant(created, where);
  const statusCode = text(child(doc, 'docStatus'), 'value') ?? text(doc, 'docStatus') ?? 'A05';
  const status = STATUS[statusCode];
  if (status === undefined) throw new ParseError(`${where}: unknown docStatus ${statusCode}`);
  const reasonsOf = (node: XmlNode): string[] =>
    children(node, 'Reason')
      .map((r) => text(r, 'text') ?? text(r, 'code'))
      .filter((r): r is string => r !== undefined);
  const documentReasons = reasonsOf(doc);

  return children(doc, 'TimeSeries').flatMap((ts, index): Outage[] => {
    const at = `${where}, TimeSeries ${index + 1}`;
    const businessType = requiredText(ts, 'businessType', at);
    const kind = KIND[businessType];
    if (kind === undefined) throw new ParseError(`${at}: unknown businessType ${businessType}`);

    let area: string;
    let areaTo: string | undefined;
    if (assetKind === 'transmission') {
      area = areaCode(requiredText(ts, 'out_Domain.mRID', at));
      areaTo = areaCode(requiredText(ts, 'in_Domain.mRID', at));
    } else {
      area = areaCode(requiredText(ts, 'biddingZone_Domain.mRID', at));
    }

    // Availability over the outage: the lowest published value, and the period bounds as a fallback for start/end.
    let availableMw: number | null = null;
    let periodStart: number | undefined;
    let periodEnd: number | undefined;
    const curveType = text(ts, 'curveType') ?? 'A03';
    for (const period of children(ts, 'Available_Period')) {
      const expanded = expandPeriod(period, curveType, 'quantity', at);
      for (const p of expanded.points) {
        if (p.v !== null) availableMw = availableMw === null ? p.v : Math.min(availableMw, p.v);
        periodStart = periodStart === undefined ? p.t : Math.min(periodStart, p.t);
        periodEnd = periodEnd === undefined ? p.tEnd : Math.max(periodEnd, p.tEnd);
      }
    }
    const start = dateAndTime(ts, 'start_DateAndOrTime', at) ?? periodStart;
    const end = dateAndTime(ts, 'end_DateAndOrTime', at) ?? periodEnd;
    if (start === undefined || end === undefined) throw new ParseError(`${at}: no start or end`);
    if (end < start) throw new ParseError(`${at}: ends before it starts`);

    interface Asset {
      assetId: string | null;
      assetName: string | null;
      psrType: string | null;
      nominalMw: number | null;
    }
    let assets: Asset[];
    if (assetKind === 'transmission') {
      const listed = children(ts, 'Asset_RegisteredResource').map((asset) => ({
        assetId: text(asset, 'mRID') ?? null,
        assetName: text(asset, 'name') ?? null,
        psrType: text(asset, 'asset_PSRType.psrType') ?? null,
        nominalMw: null,
      }));
      assets = listed.length > 0 ? listed : [{ assetId: null, assetName: null, psrType: null, nominalMw: null }];
    } else {
      const unit = 'production_RegisteredResource.pSRType.powerSystemResources';
      assets = [
        {
          assetId: text(ts, `${unit}.mRID`) ?? text(ts, 'production_RegisteredResource.mRID') ?? null,
          assetName: text(ts, `${unit}.name`) ?? text(ts, 'production_RegisteredResource.name') ?? null,
          psrType: text(ts, 'production_RegisteredResource.pSRType.psrType') ?? null,
          nominalMw: optionalNumber(text(ts, `${unit}.nominalP`), at),
        },
      ];
    }
    const unitName = text(ts, 'quantity_Measure_Unit.name') ?? text(ts, 'quantity_Measurement_Unit.name');
    if (unitName !== undefined && unitName !== 'MAW') throw new ParseError(`${at}: unsupported unit ${unitName}`);

    // A reason on the TimeSeries is more specific than one on the document.
    const tsReasons = reasonsOf(ts);
    const reasons = tsReasons.length > 0 ? tsReasons : documentReasons;

    return assets.map(({ assetId, assetName, psrType, nominalMw }) => ({
      source: 'entsoe',
      assetKind,
      area,
      ...(areaTo !== undefined ? { areaTo } : {}),
      kind,
      status,
      start,
      end,
      documentId,
      revision,
      createdAt,
      assetId,
      assetName,
      psrType,
      nominalMw,
      availableMw,
      unavailableMw: nominalMw !== null && availableMw !== null ? Math.max(0, nominalMw - availableMw) : null,
      reason: reasons.length > 0 ? reasons.join('; ') : null,
      licence: ENTSOE_TP_LICENCE,
    }));
  });
}
