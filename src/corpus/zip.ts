import { inflateRawSync } from 'node:zlib';

/**
 * A minimal ZIP reader, for the one archive shape this repo has to open.
 *
 * XFUND ships its images as `.zip` per language, and nothing in the dependency
 * list can open one. The choices were a new dependency or eighty lines. This is
 * the eighty lines, and it is the right trade here for two reasons that are
 * specific to this repo rather than general dogma:
 *
 * - Every dependency is pinned exactly and justified in the commit that adds it,
 *   and "we needed `inflateRawSync` plus a directory parser" is a thin case when
 *   `node:zlib` already ships the hard half.
 * - The suite passes offline (`tesseract.js` language data is vendored for the
 *   same reason), so an install-time fetch on a machine that has already
 *   downloaded the archive would be a new way for the run to fail.
 *
 * What it supports is exactly what XFUND uses: stored (method 0) and deflated
 * (method 8) entries, read from the central directory. Anything else raises by
 * name rather than returning something plausible — a benchmark is worthless if
 * the bytes it scored were quietly wrong.
 */

export class ZipFormatError extends Error {
  override readonly name = 'ZipFormatError';
}

export interface ZipEntry {
  readonly name: string;
  readonly bytes: Uint8Array;
}

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP64_END_LOCATOR = 0x07064b50;

/**
 * Find the end-of-central-directory record.
 *
 * It is at the end of the file, but a trailing comment of up to 65535 bytes can
 * sit after it, so the signature is searched for backwards rather than read at a
 * fixed offset.
 */
function findEndOfCentralDirectory(view: DataView): number {
  const maxComment = 0xffff;
  const start = Math.max(0, view.byteLength - maxComment - 22);
  for (let offset = view.byteLength - 22; offset >= start; offset--) {
    if (view.getUint32(offset, true) === END_OF_CENTRAL_DIRECTORY) return offset;
  }
  throw new ZipFormatError('not a ZIP archive: no end-of-central-directory record');
}

/** Read one entry's bytes, given its local-header offset and directory metadata. */
function readEntryData(
  bytes: Uint8Array,
  view: DataView,
  localOffset: number,
  method: number,
  compressedSize: number,
  name: string,
): Uint8Array {
  if (view.getUint32(localOffset, true) !== LOCAL_HEADER) {
    throw new ZipFormatError(`${name}: local header not found at offset ${localOffset}`);
  }
  // The local header repeats the name and extra-field lengths, and they may
  // differ from the central directory's. The local ones are authoritative for
  // where the data starts.
  const nameLength = view.getUint16(localOffset + 26, true);
  const extraLength = view.getUint16(localOffset + 28, true);
  const dataStart = localOffset + 30 + nameLength + extraLength;
  const compressed = bytes.subarray(dataStart, dataStart + compressedSize);

  if (method === 0) return compressed;
  if (method === 8) return new Uint8Array(inflateRawSync(compressed));
  throw new ZipFormatError(`${name}: compression method ${method} is not supported`);
}

/**
 * Every file entry in the archive, directories omitted.
 *
 * `filter` is applied to the name *before* decompression, so reading two of the
 * two hundred images in an XFUND archive costs two inflates rather than two
 * hundred.
 */
export function readZip(
  archive: Uint8Array,
  filter: (name: string) => boolean = () => true,
): ZipEntry[] {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const eocd = findEndOfCentralDirectory(view);

  const entryCount = view.getUint16(eocd + 10, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  if (directoryOffset === 0xffffffff || entryCount === 0xffff) {
    // ZIP64. XFUND's archives are well under 4 GB, so this is a
    // "the archive is not what we thought" signal rather than a feature gap.
    throw new ZipFormatError(
      'ZIP64 archives are not supported' +
        (view.getUint32(eocd - 20, true) === ZIP64_END_LOCATOR ? ' (ZIP64 locator present)' : ''),
    );
  }

  const decoder = new TextDecoder('utf-8');
  const entries: ZipEntry[] = [];
  let cursor = directoryOffset;

  for (let i = 0; i < entryCount; i++) {
    if (view.getUint32(cursor, true) !== CENTRAL_HEADER) {
      throw new ZipFormatError(`central directory entry ${i} has a bad signature`);
    }
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const localOffset = view.getUint32(cursor + 42, true);
    const name = decoder.decode(archive.subarray(cursor + 46, cursor + 46 + nameLength));

    cursor += 46 + nameLength + extraLength + commentLength;

    // A directory entry. Nothing to read.
    if (name.endsWith('/')) continue;
    if (!filter(name)) continue;

    entries.push({
      name,
      bytes: readEntryData(archive, view, localOffset, method, compressedSize, name),
    });
  }

  return entries;
}

/** Just the names, without inflating anything. */
export function listZip(archive: Uint8Array): string[] {
  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const eocd = findEndOfCentralDirectory(view);
  const entryCount = view.getUint16(eocd + 10, true);
  const decoder = new TextDecoder('utf-8');
  let cursor = view.getUint32(eocd + 16, true);
  const names: string[] = [];

  for (let i = 0; i < entryCount; i++) {
    if (view.getUint32(cursor, true) !== CENTRAL_HEADER) {
      throw new ZipFormatError(`central directory entry ${i} has a bad signature`);
    }
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const name = decoder.decode(archive.subarray(cursor + 46, cursor + 46 + nameLength));
    cursor += 46 + nameLength + extraLength + commentLength;
    if (!name.endsWith('/')) names.push(name);
  }

  return names;
}
