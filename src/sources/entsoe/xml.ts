import { XMLParser } from 'fast-xml-parser';
import { ParseError } from '../../core/errors.js';
import { parseResolution, type Resolution } from '../../core/resolution.js';
import { addResolution, parseInstant } from '../../core/time.js';

/** Generic reading of ENTSO-E XML documents (design §6). */

/** Elements that are lists even when a document holds only one of them. */
const ARRAY_TAGS = new Set(['TimeSeries', 'Period', 'Point', 'Reason', 'Available_Period', 'Asset_RegisteredResource']);

const parser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true,
  processEntities: true,
  isArray: (name) => ARRAY_TAGS.has(name),
});

export type XmlNode = Record<string, unknown>;

export interface EntsoeDocument {
  /** Name of the root element without namespace, e.g. `Publication_MarketDocument`. */
  root: string;
  node: XmlNode;
}

/** Parses one XML document and returns its root element. Throws `ParseError` for anything that is not XML. */
export function parseXml(text: string): EntsoeDocument {
  let parsed: unknown;
  try {
    parsed = parser.parse(text, true);
  } catch (err) {
    throw new ParseError(`ENTSO-E response is not valid XML: ${(err as Error).message}`, { cause: err });
  }
  if (parsed === null || typeof parsed !== 'object') throw new ParseError('ENTSO-E response is empty');
  const roots = Object.keys(parsed).filter((key) => key !== '?xml');
  const root = roots[0];
  if (roots.length !== 1 || root === undefined) throw new ParseError('ENTSO-E response has no single root element');
  const node = (parsed as XmlNode)[root];
  return { root, node: node !== null && typeof node === 'object' ? (node as XmlNode) : {} };
}

/** A child element as a node, or `undefined`. */
export function child(node: XmlNode, name: string): XmlNode | undefined {
  const value = node[name];
  if (Array.isArray(value)) return value[0] as XmlNode | undefined;
  return value !== null && typeof value === 'object' ? (value as XmlNode) : undefined;
}

/** Child elements as a list of nodes. */
export function children(node: XmlNode, name: string): XmlNode[] {
  const value = node[name];
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]).filter((v): v is XmlNode => v !== null && typeof v === 'object');
}

/** Text of a child element (`a.b` addresses a flat element name containing a dot), or `undefined`. */
export function text(node: XmlNode | undefined, name: string): string | undefined {
  if (node === undefined) return undefined;
  const value = node[name];
  const first = Array.isArray(value) ? value[0] : value;
  if (typeof first === 'string') return first === '' ? undefined : first;
  if (typeof first === 'number') return String(first);
  return undefined;
}

export function requiredText(node: XmlNode, name: string, where: string): string {
  const value = text(node, name);
  if (value === undefined) throw new ParseError(`${where}: missing <${name}>`);
  return value;
}

/** A finite number, or `ParseError`. */
export function toNumber(value: string, where: string): number {
  const n = Number(value);
  if (value.trim() === '' || !Number.isFinite(n)) throw new ParseError(`${where}: "${value}" is not a number`);
  return n;
}

/** ENTSO-E instants such as `2025-03-29T23:00Z`. */
export function toInstant(value: string, where: string): number {
  try {
    return parseInstant(value);
  } catch (err) {
    throw new ParseError(`${where}: invalid instant "${value}"`, { cause: err });
  }
}

/** Reason of an `Acknowledgement_MarketDocument`, as `code: text`. */
export function acknowledgementReason(node: XmlNode): { code: string | undefined; text: string } {
  const reasons = children(node, 'Reason');
  const texts = reasons.map((r) => text(r, 'text')).filter((t): t is string => t !== undefined);
  const code = text(reasons[0], 'code');
  return { code, text: texts.join('; ') || (code !== undefined ? `reason code ${code}` : 'no reason given') };
}

/** One period with its points expanded onto the time grid. */
export interface ExpandedPoint {
  t: number;
  /** End of the point's period, so callers can tell whether it overlaps a query interval. */
  tEnd: number;
  v: number | null;
}

export interface ExpandedPeriod {
  resolution: Resolution;
  points: ExpandedPoint[];
}

/** Most slots one period may hold: a year at 15 minutes plus margin. */
const MAX_SLOTS = 40_000;

/**
 * Expands one `<Period>` onto its time grid. Point time = period start + (position − 1) × resolution, stepping the
 * wall clock for calendar resolutions. Curve type A03 repeats the last value over missing positions; A01 (the
 * default) leaves them as gaps (`v: null`). `valueTag` is `quantity` or `price.amount`.
 */
export function expandPeriod(period: XmlNode, curveType: string, valueTag: string, where: string): ExpandedPeriod {
  const interval = child(period, 'timeInterval');
  if (interval === undefined) throw new ParseError(`${where}: Period without timeInterval`);
  const start = toInstant(requiredText(interval, 'start', where), where);
  const end = toInstant(requiredText(interval, 'end', where), where);
  if (!(end > start)) throw new ParseError(`${where}: Period ends before it starts`);
  const rawResolution = requiredText(period, 'resolution', where);
  let resolution: Resolution;
  try {
    resolution = parseResolution(rawResolution);
  } catch (err) {
    throw new ParseError(`${where}: unsupported resolution "${rawResolution}"`, { cause: err });
  }

  const slots: number[] = [];
  for (let t = start; t < end; t = addResolution(start, resolution, slots.length)) {
    slots.push(t);
    if (slots.length > MAX_SLOTS) throw new ParseError(`${where}: Period has too many positions`);
  }
  if (slots[slots.length - 1] === undefined) throw new ParseError(`${where}: empty Period`);

  const values = new Map<number, number>();
  for (const point of children(period, 'Point')) {
    const position = toNumber(requiredText(point, 'position', where), where);
    if (!Number.isInteger(position) || position < 1 || position > slots.length) {
      throw new ParseError(`${where}: position ${position} outside the period (1..${slots.length})`);
    }
    const raw = text(point, valueTag);
    if (raw === undefined) continue;
    values.set(position, toNumber(raw, where));
  }

  const fill = curveType === 'A03';
  if (curveType !== 'A01' && curveType !== 'A03') throw new ParseError(`${where}: unsupported curveType "${curveType}"`);
  const points: ExpandedPoint[] = [];
  let last: number | null = null;
  for (let i = 0; i < slots.length; i++) {
    const t = slots[i] as number;
    const tEnd = slots[i + 1] ?? end;
    const value = values.get(i + 1);
    if (value !== undefined) last = value;
    points.push({ t, tEnd, v: value ?? (fill ? last : null) });
  }
  return { resolution, points };
}
