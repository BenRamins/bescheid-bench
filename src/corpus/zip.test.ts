import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { listZip, readZip, ZipFormatError } from './zip.ts';

/**
 * The archives are built here rather than committed, so the test states the
 * format it expects instead of asserting against a blob nobody can read.
 */

interface BuildEntry {
  name: string;
  data: Uint8Array;
  /** 0 stored, 8 deflated. */
  method?: number;
}

function crc32(bytes: Uint8Array): number {
  let crc = ~0;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ~crc >>> 0;
}

function buildZip(entries: BuildEntry[]): Uint8Array {
  const parts: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const method = entry.method ?? 8;
    const name = new TextEncoder().encode(entry.name);
    const payload =
      method === 0 ? entry.data : new Uint8Array(deflateRawSync(Buffer.from(entry.data)));

    const local = new Uint8Array(30 + name.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(8, method, true);
    localView.setUint32(14, crc32(entry.data), true);
    localView.setUint32(18, payload.length, true);
    localView.setUint32(22, entry.data.length, true);
    localView.setUint16(26, name.length, true);
    local.set(name, 30);

    const central = new Uint8Array(46 + name.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(10, method, true);
    centralView.setUint32(16, crc32(entry.data), true);
    centralView.setUint32(20, payload.length, true);
    centralView.setUint32(24, entry.data.length, true);
    centralView.setUint16(28, name.length, true);
    centralView.setUint32(42, offset, true);
    central.set(name, 46);

    parts.push(local, payload);
    directory.push(central);
    offset += local.length + payload.length;
  }

  const directoryBytes = Buffer.concat(directory.map((d) => Buffer.from(d)));
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, directoryBytes.length, true);
  eocdView.setUint32(16, offset, true);

  return new Uint8Array(
    Buffer.concat([...parts.map((p) => Buffer.from(p)), directoryBytes, Buffer.from(eocd)]),
  );
}

const text = (s: string): Uint8Array => new TextEncoder().encode(s);
const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe('readZip', () => {
  it('reads a deflated entry', () => {
    const archive = buildZip([{ name: 'de_val_0.jpg', data: text('a'.repeat(500)) }]);
    const entries = readZip(archive);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.name).toBe('de_val_0.jpg');
    expect(decode(entries[0]!.bytes)).toBe('a'.repeat(500));
  });

  it('reads a stored entry', () => {
    const archive = buildZip([{ name: 'plain.txt', data: text('stored'), method: 0 }]);
    expect(decode(readZip(archive)[0]!.bytes)).toBe('stored');
  });

  it('reads several entries and keeps their order', () => {
    const archive = buildZip([
      { name: 'a.jpg', data: text('one') },
      { name: 'b.jpg', data: text('two') },
      { name: 'c.jpg', data: text('three') },
    ]);
    expect(readZip(archive).map((e) => e.name)).toEqual(['a.jpg', 'b.jpg', 'c.jpg']);
  });

  it('applies the filter before inflating, so a big archive costs only what is read', () => {
    const archive = buildZip([
      { name: 'a.jpg', data: text('one') },
      { name: 'b.txt', data: text('two') },
    ]);
    const entries = readZip(archive, (name) => name.endsWith('.jpg'));
    expect(entries.map((e) => e.name)).toEqual(['a.jpg']);
  });

  it('skips directory entries', () => {
    const archive = buildZip([
      { name: 'images/', data: new Uint8Array(), method: 0 },
      { name: 'images/a.jpg', data: text('one') },
    ]);
    expect(readZip(archive).map((e) => e.name)).toEqual(['images/a.jpg']);
  });

  it('raises by name on something that is not a ZIP', () => {
    expect(() => readZip(text('not a zip file at all, not even close'))).toThrow(ZipFormatError);
  });

  it('raises rather than returning plausible bytes for an unsupported method', () => {
    const archive = buildZip([{ name: 'x.jpg', data: text('hello'), method: 0 }]);
    // Rewrite the method field in both headers to 12 (bzip2).
    const view = new DataView(archive.buffer);
    view.setUint16(8, 12, true);
    const eocdOffset = archive.length - 22;
    const directoryOffset = view.getUint32(eocdOffset + 16, true);
    view.setUint16(directoryOffset + 10, 12, true);

    expect(() => readZip(archive)).toThrow(/compression method 12 is not supported/);
  });
});

describe('listZip', () => {
  it('names every file without inflating any of them', () => {
    const archive = buildZip([
      { name: 'de_val_0.jpg', data: text('a'.repeat(1000)) },
      { name: 'de_val_1.jpg', data: text('b'.repeat(1000)) },
    ]);
    expect(listZip(archive)).toEqual(['de_val_0.jpg', 'de_val_1.jpg']);
  });
});
