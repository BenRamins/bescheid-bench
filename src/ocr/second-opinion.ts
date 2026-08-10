import { createCanvas } from '@napi-rs/canvas';
import { existsSync, readFileSync } from 'node:fs';
import { confidenceConfig } from '../confidence/config.ts';
import { rasterisePdf } from '../synth/raster.ts';
import { OCR_DPI } from './local.ts';
import { LETTERHEAD_BAND } from './regions.ts';
import { OcrFailure, type OcrResult } from './types.ts';
import type { VlmOcrAdapter } from './vlm.ts';

/**
 * The selective second opinion — V3.T1.
 *
 * R5 found the cause of `issuing_authority` recall 0.500 and did not spend its
 * second attempt on it. The taxonomy is unambiguous: **all 15 dev-split failures
 * are OCR damage on the degraded tier's stamped letterhead** — no prompt miss,
 * no registry gap, no normalisation mismatch. R9b then measured the remedy: on
 * exactly that tier the vision model reaches 1.000/0.500 on this field where
 * tesseract reaches 0.000/0.000.
 *
 * R5 declined to adopt the vision model as the engine, and was right to: it is
 * worse on `bescheid_date`, and it reports no confidence, so switching wholesale
 * takes every document's gate decision with it. What R5 scoped and did not build
 * is this — **a targeted fallback on one region**, not an engine swap:
 *
 * - It fires only when tesseract's own confidence over the letterhead is low.
 * - It re-reads the **letterhead band alone**, not the page.
 * - Its output is used for **one field**, `issuing_authority`. The other two
 *   keep tesseract's reading, its confidence and its spans.
 *
 * It cannot let a document through the gate. A field it sources carries
 * `ocr_confidence: null`, which propagates to `signals.ocr` and holds the
 * document — see `ocrConfidenceForFields`. The trade is strictly recall for
 * review load, which is the only direction this project is willing to trade in.
 */

/** The letterhead crop, ready to hand to a vision model. */
export interface LetterheadCrop {
  bytes: Uint8Array;
  mime: string;
  width: number;
  height: number;
}

export interface SecondOpinionDecision {
  fire: boolean;
  /** Why, in the words a result file and a log line both use. */
  reason: string;
  /** tesseract's letterhead confidence, or null where it reported none. */
  letterheadConfidence: number | null;
}

/**
 * tesseract's confidence over the letterhead region, or `undefined` when the
 * page has no letterhead region at all.
 *
 * `undefined` and `null` are different facts here and both are load-bearing.
 * `undefined` — no lines landed in the top band — is the *worst* case for this
 * field and the strongest reason to ask again. `null` — an engine that reports
 * no confidence — means the page was already read by the vision model, and
 * asking it a second time answers nothing.
 */
export function letterheadConfidence(ocr: OcrResult): number | null | undefined {
  const regions = ocr.pages.flatMap((page) => page.regions).filter((r) => r.kind === 'letterhead');
  if (regions.length === 0) return undefined;
  if (regions.some((region) => region.confidence === null)) return null;
  const total = regions.reduce((sum, region) => sum + (region.confidence ?? 0), 0);
  return total / regions.length;
}

/**
 * Whether to ask again, and why — the whole trigger, in one pure function so a
 * test can drive it without a model, a PDF or a canvas.
 */
export function decideSecondOpinion(
  ocr: OcrResult,
  threshold: number = confidenceConfig().letterhead_second_opinion_threshold,
): SecondOpinionDecision {
  if (ocr.failure !== null) {
    return {
      fire: false,
      reason: `OCR failed (${ocr.failure.reason}); there is no letterhead to re-read`,
      letterheadConfidence: null,
    };
  }

  const confidence = letterheadConfidence(ocr);

  if (confidence === undefined) {
    return {
      fire: true,
      reason: 'no letterhead region was recognised at all, which is the strongest case for asking again',
      letterheadConfidence: null,
    };
  }

  if (confidence === null) {
    return {
      fire: false,
      reason:
        'the engine that read this page reports no confidence, so it is already the vision model — ' +
        'asking it again would answer nothing',
      letterheadConfidence: null,
    };
  }

  if (confidence < threshold) {
    return {
      fire: true,
      reason: `letterhead confidence ${confidence.toFixed(3)} is below the ${threshold.toFixed(2)} threshold`,
      letterheadConfidence: confidence,
    };
  }

  return {
    fire: false,
    reason: `letterhead confidence ${confidence.toFixed(3)} is at or above the ${threshold.toFixed(2)} threshold`,
    letterheadConfidence: confidence,
  };
}

/**
 * The top `LETTERHEAD_BAND` of page 1, full width, as PNG bytes.
 *
 * Cropped to the **band**, not to the merged bounding box of the lines
 * tesseract found there. The two differ exactly when it matters: on a stamped
 * letterhead tesseract finds few lines or none, so its bounding box is small,
 * wrong, or absent — and cropping to it would hand the vision model a picture
 * of the damage rather than of the letterhead. The band is the region's
 * *definition* (`src/ocr/regions.ts`) and does not depend on the reading being
 * fixed.
 *
 * Rendered at `OCR_DPI` so the crop is the same pixels tesseract was given,
 * which keeps the comparison between the two readings honest.
 */
export async function cropLetterhead(
  pdfBytes: Uint8Array,
  band: number = LETTERHEAD_BAND,
): Promise<LetterheadCrop> {
  const { canvas, width, height } = await rasterisePdf(pdfBytes, OCR_DPI);
  // At least one pixel row, and never more than the page: a malformed band
  // must not produce a zero-height canvas that every encoder rejects.
  const cropHeight = Math.max(1, Math.min(height, Math.ceil(height * band)));

  const crop = createCanvas(width, cropHeight);
  const context = crop.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, width, cropHeight);
  context.drawImage(canvas, 0, 0);

  return {
    bytes: new Uint8Array(crop.toBuffer('image/png')),
    mime: 'image/png',
    width,
    height: cropHeight,
  };
}

export interface SecondOpinionReading {
  /** The vision model's transcription of the letterhead band. */
  text: string;
  /** Always `vlm` — recorded rather than assumed by the caller. */
  engine: 'vlm';
}

/**
 * Re-read one document's letterhead with the vision model.
 *
 * Returns `null` rather than throwing when the model cannot be reached: a
 * fallback that takes the run down is worse than the failure it was added to
 * repair, and the document still has tesseract's reading and tesseract's
 * confidence to fall back to.
 */
export async function readLetterheadAgain(
  pdfPath: string,
  adapter: Pick<VlmOcrAdapter, 'transcribe'>,
  band: number = LETTERHEAD_BAND,
): Promise<SecondOpinionReading | null> {
  if (!existsSync(pdfPath)) return null;
  const bytes = new Uint8Array(readFileSync(pdfPath));
  if (bytes.byteLength === 0) return null;

  try {
    const crop = await cropLetterhead(bytes, band);
    const text = await adapter.transcribe(crop.bytes, crop.mime);
    return text.trim() === '' ? null : { text, engine: 'vlm' };
  } catch (error) {
    if (error instanceof OcrFailure) return null;
    // A rasterisation failure on a document tesseract already read is odd
    // enough to be worth not swallowing silently, but it is still not worth the
    // run: the caller keeps tesseract's answer either way.
    if (error instanceof Error) return null;
    throw error;
  }
}
