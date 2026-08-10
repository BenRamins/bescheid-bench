import { createCanvas, loadImage } from '@napi-rs/canvas';
import { extname } from 'node:path';

/**
 * One page image, normalised the same way for every engine that reads it.
 *
 * This exists because of a hard limit that is easy to mistake for a bug. The
 * local `llama-server` gives each model a 4096-token context slot, and an image
 * is spent out of that same budget: a 2480×3508 XFUND scan tokenises to 4243
 * tokens and the server refuses it outright with `exceed_context_size_error`.
 * The first vision pass of run 2 failed all 199 benchmark pages that way, and
 * the failure is *loud* — a 400 with the token counts in the body — rather than
 * a quietly truncated page, which is the one mercy in it.
 *
 * The fix is to cap the longest side. The cap has to be shared, and that is the
 * real reason this module exists rather than a private helper inside
 * `src/ocr/vlm.ts`: R9b compares two engines on the same corpus, and a
 * comparison where one engine read 8.7 megapixels and the other read 2.3 is not
 * a comparison. Both read the same pixels, and the reduction is stated on the
 * row rather than left in a code path nobody opens.
 *
 * The remaining objection — "tesseract would have done better at full
 * resolution" — is answered by measuring that too, as its own row, rather than
 * by argument.
 */

/**
 * The longest side, in pixels, that a page image may have.
 *
 * 1800 rather than a rounder 1500 or 2000, for two specific reasons:
 *
 * - **1754 must pass through untouched.** A4 rendered at the degraded tier's own
 *   150 dpi is 1240×1754, and every synthetic corpus page is that. A cap below
 *   it would resample documents that already fit, invalidating a cache that cost
 *   a vision-model pass to fill.
 * - **1900 was measured to fit and 2200 was measured not to.** 1800 sits inside
 *   the verified range with roughly 900 tokens of headroom for the instruction
 *   and the answer, which is what a full-page transcription needs.
 */
export const MAX_PAGE_IMAGE_SIDE = 1800;

const IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.tif', '.tiff', '.bmp']);

/** Whether a path names a page image rather than a PDF. */
export function isPageImage(path: string): boolean {
  return IMAGE_EXTENSIONS.has(extname(path).toLowerCase());
}

/**
 * Raised for bytes this module will not hand to the native decoder.
 *
 * Caught at the adapter boundary and turned into a named `OcrFailure`, per F3
 * spec rule 4 — a file that cannot be read yields a reason and never escapes the
 * pipeline.
 */
export class UndecodableImage extends Error {
  override readonly name = 'UndecodableImage';
}

/**
 * Read a page image's dimensions from the byte stream, without decoding it.
 *
 * **This exists because `@napi-rs/canvas`'s `loadImage` does not throw on a
 * malformed JPEG — it segfaults.** Measured on the pinned version: eight bytes
 * of a plausible JPEG header (`ff d8 ff e0 …`) followed by garbage takes the
 * whole process down with exit 139. No exception, no stack, nothing for a
 * `try/catch` to catch, and every document after it in the run lost with it.
 *
 * That is strictly worse than the failure F3 spec rule 4 forbids. A file that
 * cannot be opened has to come back as a named reason; a file that cannot be
 * opened must certainly not end the run. So the header is parsed here, in
 * ordinary JavaScript, and bytes that do not describe an image are refused
 * before the native decoder ever sees them.
 *
 * It also earns its keep on the happy path: an image already inside the cap
 * needs its size and nothing else, so the common case now costs a header read
 * rather than a full decode.
 *
 * PNG and JPEG only — the two formats the benchmark and the rasteriser actually
 * produce. Anything else is refused by name rather than passed through hopefully.
 */
export function readImageSize(bytes: Uint8Array): { width: number; height: number } {
  // PNG: 8-byte signature, then IHDR with width and height as big-endian u32.
  const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (
    bytes.length >= 24 &&
    PNG_SIGNATURE.every((byte, index) => bytes[index] === byte) &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52
  ) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    if (width > 0 && height > 0) return { width, height };
    throw new UndecodableImage('PNG header declares a zero dimension');
  }

  // JPEG: walk the marker segments to the first start-of-frame, which carries
  // the dimensions. Anything malformed runs off the end and is refused.
  if (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset + 3 < bytes.length) {
      if (bytes[offset] !== 0xff) throw new UndecodableImage('JPEG marker expected');
      const marker = bytes[offset + 1]!;
      // Padding and standalone markers carry no length.
      if (marker === 0xff) {
        offset += 1;
        continue;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (offset + 4 > bytes.length) throw new UndecodableImage('JPEG segment runs past the end');
      const length = view.getUint16(offset + 2, false);
      if (length < 2 || offset + 2 + length > bytes.length) {
        throw new UndecodableImage('JPEG segment length runs past the end');
      }
      // SOF0..SOF15, excluding the four that are not start-of-frame markers.
      const isStartOfFrame =
        marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
      if (isStartOfFrame) {
        if (offset + 9 > bytes.length) throw new UndecodableImage('JPEG frame header truncated');
        const height = view.getUint16(offset + 5, false);
        const width = view.getUint16(offset + 7, false);
        if (width > 0 && height > 0) return { width, height };
        throw new UndecodableImage('JPEG frame header declares a zero dimension');
      }
      offset += 2 + length;
    }
    throw new UndecodableImage('JPEG carries no start-of-frame marker');
  }

  throw new UndecodableImage(
    `not a PNG or JPEG (first bytes ${Array.from(bytes.slice(0, 4), (b) => b.toString(16)).join(' ')})`,
  );
}

export interface NormalisedPageImage {
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly width: number;
  readonly height: number;
  /** True when the image was larger than the cap and had to be reduced. */
  readonly downscaled: boolean;
  /** The pixel dimensions as they arrived, for the provenance line. */
  readonly originalWidth: number;
  readonly originalHeight: number;
}

/**
 * Decode a page image and cap its longest side.
 *
 * An image already inside the cap is returned **byte-identical**, not re-encoded.
 * Round-tripping a JPEG through a PNG encoder would change the pixels an engine
 * reads for no reason at all, and the whole point here is that both engines read
 * the same ones.
 */
export async function normalisePageImage(
  bytes: Uint8Array,
  mime: string,
  maxSide: number = MAX_PAGE_IMAGE_SIDE,
): Promise<NormalisedPageImage> {
  // Header first, always. `loadImage` segfaults rather than throwing on
  // malformed input — see `readImageSize` — so nothing reaches the native
  // decoder until the bytes have been shown to describe an image.
  const { width, height } = readImageSize(bytes);

  if (Math.max(width, height) <= maxSide) {
    // No decode at all: the bytes are already what both engines should read.
    return {
      bytes,
      mime,
      width,
      height,
      downscaled: false,
      originalWidth: width,
      originalHeight: height,
    };
  }

  const image = await loadImage(Buffer.from(bytes));
  const scale = maxSide / Math.max(width, height);
  const targetWidth = Math.max(1, Math.round(width * scale));
  const targetHeight = Math.max(1, Math.round(height * scale));

  const canvas = createCanvas(targetWidth, targetHeight);
  const context = canvas.getContext('2d');
  // White rather than transparent: a scan has a paper background, and a
  // transparent one composites to black in some decoders — which reads as an
  // inverted page and costs an engine every character on it.
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, targetWidth, targetHeight);
  context.drawImage(image, 0, 0, targetWidth, targetHeight);

  return {
    bytes: new Uint8Array(canvas.toBuffer('image/png')),
    mime: 'image/png',
    width: targetWidth,
    height: targetHeight,
    downscaled: true,
    originalWidth: width,
    originalHeight: height,
  };
}

export function mimeForImage(path: string): string {
  const extension = extname(path).toLowerCase();
  if (extension === '.png') return 'image/png';
  if (extension === '.webp') return 'image/webp';
  if (extension === '.tif' || extension === '.tiff') return 'image/tiff';
  if (extension === '.bmp') return 'image/bmp';
  return 'image/jpeg';
}
