import { createCanvas } from '@napi-rs/canvas';
import { describe, expect, it } from 'vitest';
import {
  isPageImage,
  MAX_PAGE_IMAGE_SIDE,
  mimeForImage,
  normalisePageImage,
  readImageSize,
  UndecodableImage,
} from './page-image.ts';

/**
 * R9a — the page-image normaliser, and the crash it exists to prevent.
 *
 * `@napi-rs/canvas`'s `loadImage` **segfaults** on a malformed JPEG rather than
 * throwing: eight bytes of plausible header followed by garbage ends the process
 * with exit 139, which no `try/catch` can intercept and which takes every
 * remaining document in the run with it. That is worse than the failure F3 spec
 * rule 4 forbids, so nothing reaches the native decoder until the header has
 * been parsed here first.
 */

function png(width: number, height: number): Uint8Array {
  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);
  return new Uint8Array(canvas.toBuffer('image/png'));
}

describe('readImageSize', () => {
  it('reads a PNG’s dimensions from its IHDR', () => {
    expect(readImageSize(png(320, 240))).toEqual({ width: 320, height: 240 });
  });

  it('reads a JPEG’s dimensions from its start-of-frame marker', () => {
    const canvas = createCanvas(210, 297);
    const bytes = new Uint8Array(canvas.toBuffer('image/jpeg'));
    expect(readImageSize(bytes)).toEqual({ width: 210, height: 297 });
  });

  // The exact bytes that segfaulted the process. If this ever reaches
  // `loadImage` again the suite dies rather than fails, so the assertion is
  // that it is refused *here*.
  it('refuses a plausible JPEG header followed by garbage', () => {
    const bomb = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    expect(() => readImageSize(bomb)).toThrow(UndecodableImage);
  });

  it('refuses a JPEG whose segment length runs past the end', () => {
    // SOI, then an APP0 claiming a 60000-byte segment in an 8-byte file.
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0xea, 0x60, 0, 0]);
    expect(() => readImageSize(bytes)).toThrow(/runs past the end/);
  });

  it('refuses a JPEG that never reaches a start-of-frame marker', () => {
    // SOI + a well-formed comment segment + EOI. Structurally fine, no frame.
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x04, 0x41, 0x42, 0xff, 0xd9]);
    expect(() => readImageSize(bytes)).toThrow(/no start-of-frame/);
  });

  it('refuses bytes that are neither PNG nor JPEG, naming what it saw', () => {
    const bytes = new TextEncoder().encode('%PDF-1.7 this is a PDF, not a page image');
    expect(() => readImageSize(bytes)).toThrow(/not a PNG or JPEG/);
  });

  it('refuses an empty file rather than reading past it', () => {
    expect(() => readImageSize(new Uint8Array())).toThrow(UndecodableImage);
  });

  it('refuses a truncated PNG signature', () => {
    expect(() => readImageSize(png(10, 10).slice(0, 12))).toThrow(UndecodableImage);
  });
});

describe('normalisePageImage', () => {
  it('returns an in-cap image byte-identical, without decoding it', async () => {
    const bytes = png(1240, 1754);
    const normalised = await normalisePageImage(bytes, 'image/png');

    expect(normalised.downscaled).toBe(false);
    expect(normalised.width).toBe(1240);
    expect(normalised.height).toBe(1754);
    // The same array, not a re-encode. Both engines in R9b's comparison must
    // read the same pixels, and a PNG round trip is not the same pixels.
    expect(normalised.bytes).toBe(bytes);
  });

  it('leaves the synthetic corpus’s own 1754px render untouched', async () => {
    // The reason the cap is 1800 and not something rounder: a cap below 1754
    // would resample every corpus page and invalidate a cache that cost a
    // vision-model pass to fill.
    expect(MAX_PAGE_IMAGE_SIDE).toBeGreaterThanOrEqual(1754);
    const normalised = await normalisePageImage(png(1240, 1754), 'image/png');
    expect(normalised.downscaled).toBe(false);
  });

  it('caps an XFUND-sized scan to the longest side, preserving aspect ratio', async () => {
    // 2480x3508 is A4 at 300 dpi, which is every XFUND page and which tokenises
    // to 4243 tokens against a 4096-token slot.
    const normalised = await normalisePageImage(png(2480, 3508), 'image/png');

    expect(normalised.downscaled).toBe(true);
    expect(Math.max(normalised.width, normalised.height)).toBe(MAX_PAGE_IMAGE_SIDE);
    expect(normalised.originalWidth).toBe(2480);
    expect(normalised.originalHeight).toBe(3508);
    // 2480/3508 = 0.7069; 1272/1800 = 0.7067. Within a rounded pixel.
    const before = 2480 / 3508;
    const after = normalised.width / normalised.height;
    expect(Math.abs(before - after)).toBeLessThan(0.005);
  });

  it('raises UndecodableImage rather than crashing on malformed bytes', async () => {
    const bomb = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    await expect(normalisePageImage(bomb, 'image/jpeg')).rejects.toBeInstanceOf(UndecodableImage);
  });

  it('honours an explicit cap', async () => {
    const normalised = await normalisePageImage(png(1000, 500), 'image/png', 400);
    expect(normalised.width).toBe(400);
    expect(normalised.height).toBe(200);
    expect(normalised.downscaled).toBe(true);
  });
});

describe('isPageImage / mimeForImage', () => {
  it('recognises the page-image extensions and not a PDF', () => {
    expect(isPageImage('a/b/de_val_0.jpg')).toBe(true);
    expect(isPageImage('a/b/page.PNG')).toBe(true);
    expect(isPageImage('a/b/syn-1-000.pdf')).toBe(false);
  });

  it('maps an extension to the mime type the transport declares', () => {
    expect(mimeForImage('x.png')).toBe('image/png');
    expect(mimeForImage('x.jpg')).toBe('image/jpeg');
    expect(mimeForImage('x.jpeg')).toBe('image/jpeg');
    expect(mimeForImage('x.webp')).toBe('image/webp');
  });
});
