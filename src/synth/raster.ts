import { createCanvas, type Canvas, type SKRSContext2D } from '@napi-rs/canvas';
import { PDFDocument } from 'pdf-lib';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { openPdf } from '../ocr/pdfjs.ts';
import { createPrng } from './prng.ts';

/**
 * The degraded tier: a clean document rendered to pixels and damaged the way a
 * real office scanner damages one.
 *
 * Spec F2 rule 6 — 150-dpi greyscale, rotated between −1.5° and 1.5°, with a
 * semi-opaque stamp over part of the letterhead, re-wrapped as a PDF with no
 * text layer. Every parameter is drawn from a seeded PRNG so the degraded tier
 * is as reproducible as the clean one.
 */

export const DEGRADED_DPI = 150;
const PDF_DPI = 72;
export const MAX_ROTATION_DEGREES = 1.5;

/**
 * The largest raster this harness will allocate, in pixels.
 *
 * The viewport is the PDF's *own declared* page size scaled by `dpi/72`, and a
 * document chooses its own MediaBox. `MAX_PAGES` bounds how many pages are read;
 * nothing bounded how big one is. An A0 page at 200 dpi is ~62M pixels — 248 MB
 * of RGBA before anything is drawn — and the PDF spec's 14400 pt maximum
 * computes to about 6.1 GiB. `@napi-rs/canvas` does throw on the extreme end
 * (which `LocalOcrAdapter` turns into a named `OcrFailure`), but the middle of
 * that range succeeds and simply eats the machine.
 *
 * 40M pixels is roughly A3 at 300 dpi — comfortably above any real Bescheid,
 * and refusing above it is a named failure rather than a memory spike.
 */
export const MAX_RASTER_PIXELS = 40_000_000;

/**
 * Render page 1 of an *already-open* PDF document to an RGBA raster at the
 * given dpi — P9. Split out of `rasterisePdf` so a caller that already holds
 * a `PDFDocumentProxy` (the OCR path, once it stops finding a text layer)
 * does not have to re-open the same bytes a second time to get here. Carries
 * the `MAX_RASTER_PIXELS` guard with it: this check must hold on every
 * rasterisation path, not just the one that also owns the open.
 */
export async function rasteriseDocument(
  document: PDFDocumentProxy,
  dpi = DEGRADED_DPI,
): Promise<{ canvas: Canvas; width: number; height: number }> {
  const page = await document.getPage(1);
  const viewport = page.getViewport({ scale: dpi / PDF_DPI });
  const width = Math.ceil(viewport.width);
  const height = Math.ceil(viewport.height);

  // Refuse before allocating, not after failing to.
  if (width * height > MAX_RASTER_PIXELS) {
    throw new Error(
      `cannot rasterise: page 1 is ${width}x${height} px at ${dpi} dpi ` +
        `(${width * height} pixels, over the ${MAX_RASTER_PIXELS} limit)`,
    );
  }

  const canvas = createCanvas(width, height);
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, height);

  // @napi-rs/canvas implements the 2D surface pdfjs renders against, but its
  // types are its own rather than the DOM's.
  await page.render({ canvasContext: context, viewport, canvas } as unknown as Parameters<
    typeof page.render
  >[0]).promise;

  return { canvas, width, height };
}

/** Open a PDF from raw bytes, rasterise page 1, and release. */
export async function rasterisePdf(
  bytes: Uint8Array,
  dpi = DEGRADED_DPI,
): Promise<{ canvas: Canvas; width: number; height: number }> {
  const opened = await openPdf(bytes);
  if (!opened.ok) throw new Error(`cannot rasterise: ${opened.failure.message}`);

  try {
    return await rasteriseDocument(opened.document, dpi);
  } finally {
    await opened.release();
  }
}

function toGreyscale(context: SKRSContext2D, width: number, height: number): void {
  const image = context.getImageData(0, 0, width, height);
  const data = image.data;
  for (let i = 0; i < data.length; i += 4) {
    const value = Math.round(0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!);
    data[i] = value;
    data[i + 1] = value;
    data[i + 2] = value;
  }
  context.putImageData(image, 0, 0);
}

export interface DegradeParameters {
  rotationDegrees: number;
  stamp: { x: number; y: number; width: number; height: number; alpha: number };
}

/** Deterministic damage parameters for one document. */
export function degradeParameters(seed: number, index: number): DegradeParameters {
  const prng = createPrng(seed * 7919 + index);
  return {
    rotationDegrees: (prng.next() * 2 - 1) * MAX_ROTATION_DEGREES,
    stamp: {
      // Fractions of the page. The band covers part of the letterhead, with
      // enough jitter that some documents lose more of the authority than others.
      x: 0.04 + prng.next() * 0.22,
      y: 0.035 + prng.next() * 0.03,
      width: 0.3 + prng.next() * 0.16,
      height: 0.03 + prng.next() * 0.018,
      alpha: 0.55 + prng.next() * 0.3,
    },
  };
}

/**
 * Rasterise, rotate, stamp and desaturate a clean document, then wrap the
 * result as a PDF whose only content is an image — no text layer, by
 * construction rather than by stripping one out.
 */
export async function degradeDocument(
  cleanPdf: Uint8Array,
  seed: number,
  index: number,
): Promise<Uint8Array> {
  const source = await rasterisePdf(cleanPdf);
  const parameters = degradeParameters(seed, index);

  const target = createCanvas(source.width, source.height);
  const context = target.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, source.width, source.height);

  context.save();
  context.translate(source.width / 2, source.height / 2);
  context.rotate((parameters.rotationDegrees * Math.PI) / 180);
  context.translate(-source.width / 2, -source.height / 2);
  context.drawImage(source.canvas, 0, 0);
  context.restore();

  const stamp = parameters.stamp;
  context.save();
  context.globalAlpha = stamp.alpha;
  context.fillStyle = '#5a5a5a';
  context.fillRect(
    stamp.x * source.width,
    stamp.y * source.height,
    stamp.width * source.width,
    stamp.height * source.height,
  );
  context.globalAlpha = Math.min(1, stamp.alpha + 0.2);
  context.strokeStyle = '#2f2f2f';
  context.lineWidth = 3;
  context.strokeRect(
    stamp.x * source.width,
    stamp.y * source.height,
    stamp.width * source.width,
    stamp.height * source.height,
  );
  context.restore();

  toGreyscale(context, source.width, source.height);

  const png = target.toBuffer('image/png');

  const pdf = await PDFDocument.create();
  pdf.setTitle('Gescannter Bescheid (degradiert)');
  pdf.setProducer('bescheid-bench synthetic corpus generator');
  pdf.setCreator('bescheid-bench');
  pdf.setCreationDate(new Date(Date.UTC(2026, 0, 1)));
  pdf.setModificationDate(new Date(Date.UTC(2026, 0, 1)));

  const image = await pdf.embedPng(png);
  const pageWidth = (source.width / DEGRADED_DPI) * PDF_DPI;
  const pageHeight = (source.height / DEGRADED_DPI) * PDF_DPI;
  const page = pdf.addPage([pageWidth, pageHeight]);
  page.drawImage(image, { x: 0, y: 0, width: pageWidth, height: pageHeight });

  return pdf.save({ useObjectStreams: false });
}
