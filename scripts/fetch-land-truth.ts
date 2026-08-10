import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gzipSync, inflateRawSync } from 'node:zlib';
import { errLine, installStreamGuards, outLine } from '../src/meta/cli.ts';
import { digestOf, fetchHttpCapped, SourceUnreachableError } from '../src/corpus/fetch.ts';
import {
  GEONAMES_FILE,
  LAND_TRUTH_DIR,
  OPENPLZ_FILE,
  SOURCES_FILE,
  landTruthPath,
} from '../src/rules/land-truth.ts';
import { repoRoot } from '../src/meta/env.ts';
import { resolve } from 'node:path';

/**
 * `pnpm fetch:land-truth` — AMT-68 step 1.
 *
 * One-off, network, human-run. Vendors two authoritative datasets into
 * `vendor/land-truth/` so `src/rules/land-truth.test.ts` can verify
 * `src/rules/land.ts`'s three curated tables offline, forever. Not part of
 * `pnpm test`, `pnpm demo` or `pnpm doctor` — the vendored bytes are the
 * contract; this script is only how they got there.
 *
 * Mirrors `scripts/fetch-corpus.ts` in shape and reuses its hash-pinned fetch
 * discipline (`fetchHttpCapped`, `digestOf`, `SourceUnreachableError`) from
 * `src/corpus/fetch.ts`. The https handling, the cap and the error types are
 * shared; the zip and pagination logic below is specific to this one-off
 * fetch and lives here rather than in `src/`.
 *
 * Idempotent: a target file whose sha256 already matches what `SOURCES.md`
 * recorded is left alone and nothing is re-fetched for it. Every console line
 * goes through `outLine`/`errLine`, so a captured run on Windows is
 * transliterated to ASCII per ADR-0004 — the vendored *files* below are
 * written straight to disk with `writeFileSync`, never through that
 * boundary, so the German place names inside them stay UTF-8.
 */

installStreamGuards();

const GEONAMES_URL = 'https://download.geonames.org/export/zip/DE.zip';
const OPENPLZ_PAGE_SIZE = 50;
const OPENPLZ_PAGE_DELAY_MS = 100;
const FEDERAL_STATE_KEYS = Array.from({ length: 16 }, (_, i) => String(i + 1).padStart(2, '0'));

// ---------------------------------------------------------------------------
// A minimal ZIP reader — just enough to pull one named, stored-or-deflated
// entry out of a small, well-formed archive. GeoNames' country zips are two
// entries (`readme.txt`, `<CC>.txt`), no encryption, no zip64, no spanning.
// Node has `node:zlib` for raw DEFLATE but no zip *container* reader, and the
// alternative — a new npm dependency for one call site — is a worse trade for
// ~80 lines of well-understood, self-contained binary parsing. Precedent: this
// project already hand-rolls a binary format elsewhere (the RC4 encryptor
// used to generate password-protected adversarial-tier PDFs).
// ---------------------------------------------------------------------------

class ZipFormatError extends Error {
  override readonly name = 'ZipFormatError';
  constructor(reason: string) {
    super(`not a well-formed zip archive: ${reason}`);
  }
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
/** Fixed part of the end-of-central-directory record; the comment (variable, up to 65535 bytes) follows. */
const EOCD_FIXED_SIZE = 22;
const MAX_COMMENT_SIZE = 65535;

const CRC_TABLE = buildCrcTable();

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function view(bytes: Uint8Array, offset: number, length: number): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, length);
}

function findEndOfCentralDirectory(zip: Uint8Array): DataView {
  const searchFloor = Math.max(0, zip.length - (EOCD_FIXED_SIZE + MAX_COMMENT_SIZE));
  for (let offset = zip.length - EOCD_FIXED_SIZE; offset >= searchFloor; offset--) {
    if (view(zip, offset, 4).getUint32(0, true) === EOCD_SIGNATURE) {
      return view(zip, offset, zip.length - offset);
    }
  }
  throw new ZipFormatError('no end-of-central-directory record found');
}

/** Extract one named entry from a small, well-formed zip archive. */
function extractZipEntry(zip: Uint8Array, entryName: string): Uint8Array {
  const eocd = findEndOfCentralDirectory(zip);
  const totalEntries = eocd.getUint16(10, true);
  let cursor = eocd.getUint32(16, true);

  for (let i = 0; i < totalEntries; i++) {
    const header = view(zip, cursor, 46);
    if (header.getUint32(0, true) !== CENTRAL_DIR_SIGNATURE) {
      throw new ZipFormatError(`central directory entry ${i} has a bad signature`);
    }
    const compressionMethod = header.getUint16(10, true);
    const expectedCrc32 = header.getUint32(16, true);
    const compressedSize = header.getUint32(20, true);
    const uncompressedSize = header.getUint32(24, true);
    const nameLength = header.getUint16(28, true);
    const extraLength = header.getUint16(30, true);
    const commentLength = header.getUint16(32, true);
    const localHeaderOffset = header.getUint32(42, true);
    const name = Buffer.from(zip.buffer, zip.byteOffset + cursor + 46, nameLength).toString('utf8');

    if (name === entryName) {
      return readLocalEntry(zip, localHeaderOffset, {
        compressionMethod,
        compressedSize,
        uncompressedSize,
        expectedCrc32,
        entryName,
      });
    }
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  throw new ZipFormatError(`no entry named "${entryName}" in the central directory`);
}

function readLocalEntry(
  zip: Uint8Array,
  offset: number,
  meta: {
    compressionMethod: number;
    compressedSize: number;
    uncompressedSize: number;
    expectedCrc32: number;
    entryName: string;
  },
): Uint8Array {
  const header = view(zip, offset, 30);
  if (header.getUint32(0, true) !== LOCAL_FILE_SIGNATURE) {
    throw new ZipFormatError(`local file header for "${meta.entryName}" has a bad signature`);
  }
  const nameLength = header.getUint16(26, true);
  const extraLength = header.getUint16(28, true);
  const dataStart = offset + 30 + nameLength + extraLength;
  const compressed = zip.subarray(dataStart, dataStart + meta.compressedSize);

  let data: Uint8Array;
  if (meta.compressionMethod === 0) {
    data = compressed;
  } else if (meta.compressionMethod === 8) {
    data = inflateRawSync(compressed);
  } else {
    throw new ZipFormatError(
      `"${meta.entryName}" uses unsupported compression method ${meta.compressionMethod}`,
    );
  }

  if (data.length !== meta.uncompressedSize) {
    throw new ZipFormatError(
      `"${meta.entryName}" decompressed to ${data.length} bytes, expected ${meta.uncompressedSize}`,
    );
  }
  if (crc32(data) !== meta.expectedCrc32) {
    throw new ZipFormatError(`"${meta.entryName}" failed its CRC-32 check after decompression`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// SOURCES.md — read for idempotency, rewritten (whole file) after a fetch.
// ---------------------------------------------------------------------------

interface SourceRecord {
  file: string;
  url: string;
  sha256: string;
  bytes: number;
  rows: number;
  retrieved: string;
  licence: string;
  attribution: string;
}

function readRecordedSha256(file: string): string | null {
  const path = landTruthPath(SOURCES_FILE);
  if (!existsSync(path)) return null;
  const text = readFileSync(path, 'utf8');
  const section = text.split(/^## /m).find((block) => block.startsWith(file));
  return section?.match(/-\s*sha256:\s*`?([0-9a-f]{64})`?/)?.[1] ?? null;
}

function readAllRecords(): Map<string, SourceRecord> {
  const path = landTruthPath(SOURCES_FILE);
  const records = new Map<string, SourceRecord>();
  if (!existsSync(path)) return records;
  const text = readFileSync(path, 'utf8');
  for (const block of text.split(/^## /m).slice(1)) {
    const file = block.split('\n', 1)[0]!.trim();
    const field = (name: string) => block.match(new RegExp(`-\\s*${name}:\\s*(.+)`))?.[1]?.trim();
    const sha256 = field('sha256')?.replace(/`/g, '');
    const bytes = field('bytes');
    const rows = field('rows');
    const url = field('URL');
    const retrieved = field('retrieved');
    const licence = field('licence');
    const attribution = field('attribution');
    if (sha256 && bytes && rows && url && retrieved && licence && attribution) {
      records.set(file, {
        file,
        url,
        sha256,
        bytes: Number(bytes),
        rows: Number(rows),
        retrieved,
        licence,
        attribution,
      });
    }
  }
  return records;
}

function writeSources(records: Map<string, SourceRecord>): void {
  const lines: string[] = [
    '# vendor/land-truth/ — provenance',
    '',
    'Written by `pnpm fetch:land-truth` (`scripts/fetch-land-truth.ts`). Do not edit by',
    'hand — re-run the script, which is idempotent against the sha256 recorded here.',
    '',
  ];
  for (const file of [GEONAMES_FILE, OPENPLZ_FILE]) {
    const record = records.get(file);
    if (!record) continue;
    lines.push(
      `## ${record.file}`,
      '',
      `- URL: ${record.url}`,
      `- sha256: \`${record.sha256}\``,
      `- bytes: ${record.bytes}`,
      `- rows: ${record.rows}`,
      `- retrieved: ${record.retrieved}`,
      `- licence: ${record.licence}`,
      `- attribution: ${record.attribution}`,
      '',
    );
  }
  writeFileSync(landTruthPath(SOURCES_FILE), lines.join('\n'), 'utf8');
}

// ---------------------------------------------------------------------------
// GeoNames
// ---------------------------------------------------------------------------

async function ensureGeonames(records: Map<string, SourceRecord>, today: string): Promise<void> {
  const target = landTruthPath(GEONAMES_FILE);
  if (existsSync(target)) {
    const recordedSha = readRecordedSha256(GEONAMES_FILE);
    const actualSha = digestOf(new Uint8Array(readFileSync(target)));
    if (recordedSha === actualSha) {
      outLine(`geonames: cached, sha256 ${actualSha.slice(0, 12)}... matches ${SOURCES_FILE}`);
      return;
    }
  }

  outLine(`geonames: fetching ${GEONAMES_URL}`);
  const zipBytes = await fetchHttpCapped(GEONAMES_URL, 'geonames-DE.zip');
  const deTxt = extractZipEntry(zipBytes, 'DE.txt');
  const rowCount = deTxt.length === 0 ? 0 : Buffer.from(deTxt).toString('utf8').split('\n').filter(Boolean).length;

  const gzipped = gzipSync(Buffer.from(deTxt));
  writeFileSync(target, gzipped);
  const sha256 = digestOf(new Uint8Array(gzipped));

  records.set(GEONAMES_FILE, {
    file: GEONAMES_FILE,
    url: GEONAMES_URL,
    sha256,
    bytes: gzipped.length,
    rows: rowCount,
    retrieved: today,
    licence: 'CC BY 4.0',
    attribution: 'GeoNames.org (CC BY 4.0) — https://www.geonames.org/',
  });
  outLine(`geonames: wrote ${GEONAMES_FILE} (${gzipped.length} bytes, ${rowCount} rows, sha256 ${sha256.slice(0, 12)}...)`);
}

// ---------------------------------------------------------------------------
// OpenPLZ
// ---------------------------------------------------------------------------

interface OpenPlzMunicipalityApiRow {
  key: string;
  name: string;
  federalState: { key: string; name: string };
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
}

async function fetchPaginated(pathSegment: string, stateKey: string): Promise<OpenPlzMunicipalityApiRow[]> {
  const rows: OpenPlzMunicipalityApiRow[] = [];
  for (let page = 1; ; page++) {
    const url =
      `https://openplzapi.org/de/FederalStates/${stateKey}/${pathSegment}` +
      `?page=${page}&pageSize=${OPENPLZ_PAGE_SIZE}`;
    const bytes = await fetchHttpCapped(url, `openplz-${pathSegment.toLowerCase()}-${stateKey}-page-${page}`);
    const pageRows = JSON.parse(Buffer.from(bytes).toString('utf8')) as OpenPlzMunicipalityApiRow[];
    rows.push(...pageRows);
    if (pageRows.length < OPENPLZ_PAGE_SIZE) break;
    await sleep(OPENPLZ_PAGE_DELAY_MS);
  }
  return rows;
}

/**
 * `Municipalities` alone misses Hamburg and Berlin entirely (`x-total-count: 0`
 * for both) — each is a single-district city-state where the Land, the
 * district and the municipality are the same entity, and OpenPLZ files that
 * entity under `Districts` rather than re-listing it as a `Municipality`.
 * Bremen is unaffected (it genuinely has two: Bremen and Bremerhaven, both
 * returned by `Municipalities`) but the fetch below asks `Districts` for
 * every state uniformly rather than special-casing two of them — the ~400
 * Kreise/kreisfreie Städte this adds are a harmless, mostly-redundant
 * cross-check for the other fourteen (a Kreisfreie Stadt's district name and
 * its municipality name normalise to the same string and the same Land) and
 * a load-bearing fix for these two.
 */
async function fetchFederalStateMunicipalities(stateKey: string): Promise<OpenPlzMunicipalityApiRow[]> {
  const [municipalities, districts] = await Promise.all([
    fetchPaginated('Municipalities', stateKey),
    fetchPaginated('Districts', stateKey),
  ]);
  return [...municipalities, ...districts];
}

async function ensureOpenPlz(records: Map<string, SourceRecord>, today: string): Promise<void> {
  const target = landTruthPath(OPENPLZ_FILE);
  if (existsSync(target)) {
    const recordedSha = readRecordedSha256(OPENPLZ_FILE);
    const actualSha = digestOf(new Uint8Array(readFileSync(target)));
    if (recordedSha === actualSha) {
      outLine(`openplz: cached, sha256 ${actualSha.slice(0, 12)}... matches ${SOURCES_FILE}`);
      return;
    }
  }

  outLine(`openplz: fetching municipalities for all 16 Bundeslaender, paginated`);
  const lines: string[] = [];
  for (const stateKey of FEDERAL_STATE_KEYS) {
    const rows = await fetchFederalStateMunicipalities(stateKey);
    for (const row of rows) {
      lines.push(JSON.stringify({ key: row.key, name: row.name, federalState: { name: row.federalState.name } }));
    }
    outLine(`openplz: FederalState ${stateKey} — ${rows.length} municipalities`);
  }

  const ndjson = lines.join('\n') + '\n';
  const gzipped = gzipSync(Buffer.from(ndjson, 'utf8'));
  writeFileSync(target, gzipped);
  const sha256 = digestOf(new Uint8Array(gzipped));

  records.set(OPENPLZ_FILE, {
    file: OPENPLZ_FILE,
    url: 'https://openplzapi.org/de/FederalStates/{01..16}/Municipalities?page=N&pageSize=50',
    sha256,
    bytes: gzipped.length,
    rows: lines.length,
    retrieved: today,
    licence: 'dl-de/by-2-0 + ODbL',
    attribution: 'OpenPLZ API (dl-de/by-2-0, ODbL), Destatis-derived — https://www.openplzapi.org/',
  });
  outLine(`openplz: wrote ${OPENPLZ_FILE} (${gzipped.length} bytes, ${lines.length} rows, sha256 ${sha256.slice(0, 12)}...)`);
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  mkdirSync(resolve(repoRoot, LAND_TRUTH_DIR), { recursive: true });
  const records = readAllRecords();
  const today = new Date().toISOString().slice(0, 10);

  try {
    await ensureGeonames(records, today);
    await ensureOpenPlz(records, today);
  } catch (error) {
    if (error instanceof SourceUnreachableError || error instanceof ZipFormatError) {
      errLine(`${error.name}: ${error.message}`);
      process.exit(1);
    }
    throw error;
  }

  writeSources(records);
  outLine(`done. see ${LAND_TRUTH_DIR}/${SOURCES_FILE}`);
}

await main();
