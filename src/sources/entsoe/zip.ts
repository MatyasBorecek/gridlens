import { inflateRawSync } from 'node:zlib';
import { ParseError } from '../../core/errors.js';

/**
 * A small reader for the ZIP responses of the outage endpoints (design §6). It reads the central directory and
 * supports the two methods those archives use: stored (0) and deflate (8). ZIP64, encryption and multi-disk archives
 * are rejected with `ParseError`.
 */

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
/** Largest uncompressed entry accepted; outage documents are a few kilobytes. */
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 10_000;

export interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/** True when `body` starts with a ZIP local-file header or is an empty archive. */
export function isZip(body: Uint8Array): boolean {
  return (
    body.length >= 4 &&
    body[0] === 0x50 &&
    body[1] === 0x4b &&
    ((body[2] === 0x03 && body[3] === 0x04) || (body[2] === 0x05 && body[3] === 0x06))
  );
}

/** Entries of a ZIP archive, in central-directory order. Directories are skipped. */
export function readZip(body: Uint8Array): ZipEntry[] {
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const u16 = (at: number): number => view.getUint16(at, true);
  const u32 = (at: number): number => view.getUint32(at, true);
  const inBounds = (at: number, length: number): boolean => at >= 0 && length >= 0 && at + length <= body.length;

  // The end-of-central-directory record is 22 bytes plus a comment of up to 65535 bytes.
  let eocd = -1;
  for (let at = body.length - 22; at >= Math.max(0, body.length - 22 - 0xffff); at--) {
    if (u32(at) === END_OF_CENTRAL_DIRECTORY) {
      eocd = at;
      break;
    }
  }
  if (eocd < 0) throw new ParseError('ZIP: end of central directory not found');
  if (u16(eocd + 4) !== 0 || u16(eocd + 6) !== 0) throw new ParseError('ZIP: multi-disk archives are not supported');
  const count = u16(eocd + 10);
  const cdSize = u32(eocd + 12);
  const cdOffset = u32(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new ParseError('ZIP: ZIP64 archives are not supported');
  if (count > MAX_ENTRIES) throw new ParseError(`ZIP: too many entries (${count})`);
  if (!inBounds(cdOffset, cdSize)) throw new ParseError('ZIP: central directory outside the file');

  const entries: ZipEntry[] = [];
  let at = cdOffset;
  for (let i = 0; i < count; i++) {
    if (!inBounds(at, 46) || u32(at) !== CENTRAL_HEADER) throw new ParseError(`ZIP: bad central directory entry ${i}`);
    const flags = u16(at + 8);
    const method = u16(at + 10);
    const compressedSize = u32(at + 20);
    const size = u32(at + 24);
    const nameLength = u16(at + 28);
    const extraLength = u16(at + 30);
    const commentLength = u16(at + 32);
    const localOffset = u32(at + 42);
    if (!inBounds(at + 46, nameLength)) throw new ParseError(`ZIP: bad name of entry ${i}`);
    const name = new TextDecoder().decode(body.subarray(at + 46, at + 46 + nameLength));
    at += 46 + nameLength + extraLength + commentLength;

    if (name.endsWith('/')) continue;
    if ((flags & 0x1) !== 0) throw new ParseError(`ZIP: entry "${name}" is encrypted`);
    if (compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      throw new ParseError('ZIP: ZIP64 archives are not supported');
    }
    if (size > MAX_ENTRY_BYTES) throw new ParseError(`ZIP: entry "${name}" is too large`);
    if (!inBounds(localOffset, 30) || u32(localOffset) !== LOCAL_HEADER) {
      throw new ParseError(`ZIP: bad local header of entry "${name}"`);
    }
    const dataStart = localOffset + 30 + u16(localOffset + 26) + u16(localOffset + 28);
    if (!inBounds(dataStart, compressedSize)) throw new ParseError(`ZIP: data of entry "${name}" outside the file`);
    const raw = body.subarray(dataStart, dataStart + compressedSize);

    let data: Uint8Array;
    if (method === 0) {
      data = raw;
    } else if (method === 8) {
      try {
        data = inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES });
      } catch (err) {
        throw new ParseError(`ZIP: entry "${name}" cannot be inflated`, { cause: err });
      }
    } else {
      throw new ParseError(`ZIP: entry "${name}" uses unsupported compression method ${method}`);
    }
    if (data.length !== size) throw new ParseError(`ZIP: entry "${name}" has the wrong size`);
    entries.push({ name, data });
  }
  return entries;
}
