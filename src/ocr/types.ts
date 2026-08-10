import { z } from 'zod';

/**
 * The OCR contract — F3 spec rule 1.
 *
 * `analyze(path) => Promise<OcrResult>`. The interface is the point: run 1 ships
 * one local implementation, and Azure Document Intelligence becomes one more file
 * behind the same shape (the planned substitution point).
 */

export const OCR_FAILURE_REASONS = [
  'empty_file',
  'password_protected',
  'corrupt',
  'no_text_layer',
  'too_many_pages',
  'ocr_engine_unavailable',
] as const;

export type OcrFailureReason = (typeof OCR_FAILURE_REASONS)[number];

/**
 * A named error type, per the repo's error-naming convention.
 *
 * It is thrown inside the adapter and *returned* at the pipeline boundary: F3
 * spec rule 4 requires that a file which cannot be opened yields a reason rather
 * than an exception that reaches the caller.
 */
export class OcrFailure extends Error {
  override readonly name = 'OcrFailure';

  constructor(
    readonly reason: OcrFailureReason,
    message: string,
  ) {
    super(message);
  }

  toJSON(): { reason: OcrFailureReason; message: string } {
    return { reason: this.reason, message: this.message };
  }
}

export const REGION_KINDS = ['letterhead', 'body', 'remedy'] as const;
export type RegionKind = (typeof REGION_KINDS)[number];

export const BBoxSchema = z.object({
  x: z.number(),
  y: z.number(),
  width: z.number(),
  height: z.number(),
});

/**
 * `null` means **the engine does not report one** — R9a.T3.
 *
 * tesseract emits a per-word confidence and a text layer has no character-level
 * uncertainty to report, so both produce a number. A vision model produces
 * neither. The available stand-ins are all lies of different sizes: token
 * logprobs measure the model's certainty about its own next token, not about
 * what the pixels say, and a hardcoded constant is a number with no measurement
 * behind it at all. Either would flow into `document_confidence` and change gate
 * decisions, on a project whose entire product is that its numbers mean
 * something.
 *
 * So the value is absent, and absence is carried all the way through: a null OCR
 * signal makes the document `needs_review` with a reason naming the unavailable
 * signal, rather than scoring it.
 */
export const ConfidenceSchema = z.number().min(0).max(1).nullable();

export const OcrRegionSchema = z.object({
  kind: z.enum(REGION_KINDS),
  text: z.string(),
  bbox: BBoxSchema,
  confidence: ConfidenceSchema,
});

export const OcrPageSchema = z.object({
  number: z.number().int().positive(),
  text: z.string(),
  confidence: ConfidenceSchema,
  regions: z.array(OcrRegionSchema),
});

export const OcrFailureSchema = z.object({
  reason: z.enum(OCR_FAILURE_REASONS),
  message: z.string(),
});

export const OcrResultSchema = z.object({
  doc_id: z.string(),
  /** SHA-256 of the analysed bytes — the cache key. */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  adapter: z.string(),
  /**
   * Fingerprint of the adapter configuration that produced this result. The
   * cache is invalid when it changes: a document's bytes are not the only input
   * to its confidence, and serving a stale score after retuning would silently
   * move gate decisions.
   */
  adapter_version: z.string(),
  /**
   * Which path produced the text: the PDF's own layer, or one of the two
   * recognition engines. Every value here is a **locally-executed** engine —
   * run-2 locked decision 9, which is why there is no hosted-OCR member and may
   * not be one.
   */
  source: z.enum(['text_layer', 'tesseract', 'vlm', 'none']),
  pages: z.array(OcrPageSchema),
  failure: OcrFailureSchema.nullable(),
  analysed_at: z.string(),
});

export type BBox = z.infer<typeof BBoxSchema>;
export type OcrRegion = z.infer<typeof OcrRegionSchema>;
export type OcrPage = z.infer<typeof OcrPageSchema>;
export type OcrResult = z.infer<typeof OcrResultSchema>;

export interface OcrAdapter {
  readonly name: string;
  analyze(path: string, docId: string): Promise<OcrResult>;
}

/**
 * Cache keyed on the `OcrResult` object's own identity — P13.
 *
 * `classify(ocr)` alone has 12 callers, and `classifyDocument`, `extractFields`
 * and `pipeline.ts` each re-join the same page array again. A `WeakMap` covers
 * every call site with no signature change and no test to update: an
 * `OcrResult` is a fresh object per `analyzeDocument` call and `result.pages`
 * is never mutated anywhere in the tree, so the cached string can never go
 * stale under a key that is still reachable. Entries fall out of the map on
 * their own once the `OcrResult` they were computed from is garbage collected.
 */
const textCache = new WeakMap<OcrResult, string>();

/** The whole document's text, pages joined in order. */
export function ocrText(result: OcrResult): string {
  const cached = textCache.get(result);
  if (cached !== undefined) return cached;
  const text = result.pages.map((page) => page.text).join('\n');
  textCache.set(result, text);
  return text;
}

/**
 * Mean page confidence; 0 when nothing was read, `null` when the engine does not
 * report one.
 *
 * The two zero-ish answers are different facts and are kept apart. `0` is a
 * measurement — the file could not be opened, so nothing was read. `null` is the
 * absence of a measurement, and averaging it as though it were 0 would hold
 * every VLM document for the wrong reason while claiming a number nobody
 * computed.
 */
export function ocrConfidence(result: OcrResult): number | null {
  if (result.failure !== null || result.pages.length === 0) return 0;
  if (result.pages.some((page) => page.confidence === null)) return null;
  return result.pages.reduce((sum, page) => sum + (page.confidence ?? 0), 0) / result.pages.length;
}
