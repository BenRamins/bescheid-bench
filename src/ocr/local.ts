import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { Scheduler, Worker } from 'tesseract.js';
import { confidenceConfig } from '../confidence/config.ts';
import { rasteriseDocument } from '../synth/raster.ts';
import {
  isPageImage,
  MAX_PAGE_IMAGE_SIDE,
  mimeForImage,
  normalisePageImage,
  UndecodableImage,
} from './page-image.ts';
import { extractDocumentText, openPdf, type ExtractedPageText } from './pdfjs.ts';
import { buildRegions, clampConfidence, mean, type PositionedLine } from './regions.ts';
import {
  OcrFailure,
  type OcrAdapter,
  type OcrPage,
  type OcrResult,
  type OcrFailureReason,
} from './types.ts';

/**
 * `LocalOcrAdapter` — F3 spec rule 2.
 *
 * Text layer first: a born-digital Bescheid already contains its characters, and
 * running recognition over them would invent uncertainty that is not there. When
 * there is no text layer the page is rasterised and read by a vendored
 * tesseract.js with German training data (run-1 decision 12), which reports a
 * real per-word confidence.
 *
 * The failure reasons are distinct on purpose: `needs_review` is only useful if
 * it can say *why*.
 */

/** A Verwaltungsakt is a handful of pages. Beyond this it is a bundle. */
export const MAX_PAGES = 20;

/** Recognition dpi. Above ~200 tesseract gets slower without reading better. */
export const OCR_DPI = 200;

export const TESSDATA_DIR = 'vendor/tessdata';

/**
 * A text layer is not recognition: the characters are literally in the file, so
 * there is no character-level uncertainty to report. The reserved margin is
 * region assignment, which is heuristic. Lives in `config/confidence.json` with
 * every other number that can move a gate decision.
 */
export const TEXT_LAYER_CONFIDENCE = confidenceConfig().text_layer_confidence;

export function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Everything about this adapter that can change a reported confidence. Cached
 * results carry it, and a mismatch is a cache miss.
 */
export function adapterVersion(): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        adapter: 'local',
        text_layer_confidence: TEXT_LAYER_CONFIDENCE,
        ocr_dpi: OCR_DPI,
        max_pages: MAX_PAGES,
        // A changed page-image cap changes the pixels tesseract reads on the
        // benchmark arm, which is exactly the kind of silent input change the
        // adapter version exists to invalidate.
        max_page_image_side: MAX_PAGE_IMAGE_SIDE,
      }),
    )
    .digest('hex')
    .slice(0, 12);
}

function textLayerPages(pages: readonly ExtractedPageText[]): OcrPage[] {
  return pages.map((page) => {
    const lines: PositionedLine[] = [];
    let current: { text: string[]; y: number; x: number; width: number; height: number } | null =
      null;

    for (const item of page.items) {
      // pdfjs emits one item per run; items sharing a baseline are one line.
      if (current !== null && Math.abs(current.y - item.y) < 2) {
        current.text.push(item.text);
        current.width = Math.max(current.width, item.x + item.width - current.x);
        continue;
      }
      if (current !== null) lines.push(toLine(current, page.pageHeight));
      current = {
        text: [item.text],
        y: item.y,
        x: item.x,
        width: item.width,
        height: item.height,
      };
    }
    if (current !== null) lines.push(toLine(current, page.pageHeight));

    return {
      number: page.number,
      text: page.text,
      confidence: TEXT_LAYER_CONFIDENCE,
      regions: buildRegions(lines),
    };
  });
}

function toLine(
  raw: { text: string[]; y: number; x: number; width: number; height: number },
  pageHeight: number,
): PositionedLine {
  return {
    text: raw.text.join(' ').replace(/\s+/g, ' ').trim(),
    // PDF coordinates run bottom-up; regions are described from the top.
    topFraction: pageHeight === 0 ? 0 : 1 - raw.y / pageHeight,
    bbox: { x: raw.x, y: raw.y, width: raw.width, height: raw.height },
    confidence: TEXT_LAYER_CONFIDENCE,
  };
}

let workerPromise: Promise<Worker> | null = null;

async function tesseractWorker(repoRoot: string): Promise<Worker> {
  workerPromise ??= (async () => {
    const langPath = resolve(repoRoot, TESSDATA_DIR);
    if (!existsSync(resolve(langPath, 'deu.traineddata.gz'))) {
      throw new OcrFailure(
        'ocr_engine_unavailable',
        `vendored German training data is missing from ${langPath}`,
      );
    }
    const { createWorker } = await import('tesseract.js');
    // `readOnly` keeps the run offline and writes nothing into the repo: the
    // language data is read from vendor/ and never fetched.
    return createWorker('deu', 1, { langPath, gzip: true, cacheMethod: 'readOnly' });
  })();
  return workerPromise;
}

let schedulerPromise: Promise<Scheduler> | null = null;

/**
 * Above width 1: a `createScheduler` pool of N workers, one `recognize()` in
 * flight per worker — AMT-65. `tesseractWorker` above is the width-1 path and
 * stays untouched by this, so that shape is provably unchanged; this is a
 * sibling, not a replacement, and duplicates its small tessdata check rather
 * than share a helper for the same reason.
 */
async function tesseractSchedulerPool(repoRoot: string, width: number): Promise<Scheduler> {
  schedulerPromise ??= (async () => {
    const langPath = resolve(repoRoot, TESSDATA_DIR);
    if (!existsSync(resolve(langPath, 'deu.traineddata.gz'))) {
      throw new OcrFailure(
        'ocr_engine_unavailable',
        `vendored German training data is missing from ${langPath}`,
      );
    }
    const { createWorker, createScheduler } = await import('tesseract.js');
    const scheduler = createScheduler();
    const workers = await Promise.all(
      Array.from({ length: width }, () =>
        createWorker('deu', 1, { langPath, gzip: true, cacheMethod: 'readOnly' }),
      ),
    );
    for (const worker of workers) scheduler.addWorker(worker);
    return scheduler;
  })();
  return schedulerPromise;
}

/** Release every worker, pooled or not. Tests and long-lived processes call this. */
export async function shutdownOcr(): Promise<void> {
  if (workerPromise !== null) {
    const worker = await workerPromise.catch(() => null);
    workerPromise = null;
    await worker?.terminate();
  }
  if (schedulerPromise !== null) {
    const scheduler = await schedulerPromise.catch(() => null);
    schedulerPromise = null;
    await scheduler?.terminate();
  }
}

interface TesseractWord {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
}

interface TesseractLine {
  text: string;
  confidence: number;
  bbox: { x0: number; y0: number; x1: number; y1: number };
  words?: TesseractWord[];
}

type TesseractPageData = Awaited<ReturnType<Worker['recognize']>>['data'];

function pagesFromTesseractResult(data: TesseractPageData, height: number): OcrPage[] {
  const lines: PositionedLine[] = [];
  for (const block of data.blocks ?? []) {
    for (const paragraph of block.paragraphs ?? []) {
      for (const line of (paragraph.lines ?? []) as unknown as TesseractLine[]) {
        const words = line.words ?? [];
        lines.push({
          text: line.text.replace(/\s+/g, ' ').trim(),
          topFraction: height === 0 ? 0 : line.bbox.y0 / height,
          bbox: {
            x: line.bbox.x0,
            y: line.bbox.y0,
            width: line.bbox.x1 - line.bbox.x0,
            height: line.bbox.y1 - line.bbox.y0,
          },
          // Per-word confidence, averaged — F3 spec rule 2.
          // tesseract always reports one, so `mean` cannot return null here —
          // `?? 0` is the type narrowing, not a fallback that could fire.
          confidence: clampConfidence(
            ((words.length > 0 ? mean(words.map((w) => w.confidence)) : line.confidence) ?? 0) / 100,
          ),
        });
      }
    }
  }

  return [
    {
      number: 1,
      text: data.text,
      confidence: clampConfidence(
        (lines.length > 0 ? mean(lines.map((l) => l.confidence)) : data.confidence / 100) ?? 0,
      ),
      regions: buildRegions(lines),
    },
  ];
}

/** `concurrency <= 1` is the original, unwidened path: one memoised worker, unchanged. */
async function recognisePages(
  document: PDFDocumentProxy,
  repoRoot: string,
  concurrency: number,
): Promise<OcrPage[]> {
  if (concurrency <= 1) {
    const worker = await tesseractWorker(repoRoot);
    const { canvas, height } = await rasteriseDocument(document, OCR_DPI);
    const { data } = await worker.recognize(canvas.toBuffer('image/png'), {}, { blocks: true, text: true });
    return pagesFromTesseractResult(data, height);
  }

  const scheduler = await tesseractSchedulerPool(repoRoot, concurrency);
  const { canvas, height } = await rasteriseDocument(document, OCR_DPI);
  const { data } = await scheduler.addJob(
    'recognize',
    canvas.toBuffer('image/png'),
    {},
    { blocks: true, text: true },
  );
  return pagesFromTesseractResult(data, height);
}

/**
 * Recognise an already-decoded page image — R2.T2.
 *
 * Deliberately does not go through `recognisePages`: that one owns rasterising a
 * PDF at `OCR_DPI`, and there is no PDF here. Feeding these bytes through a
 * synthetic PDF just to reuse the call would resample the page for no reason and
 * put the two engines in R9b's comparison on different pixels.
 */
async function recogniseImage(
  image: Uint8Array,
  height: number,
  repoRoot: string,
): Promise<OcrPage[]> {
  const worker = await tesseractWorker(repoRoot);
  const { data } = await worker.recognize(Buffer.from(image), {}, { blocks: true, text: true });
  return pagesFromTesseractResult(data, height);
}

function failed(
  docId: string,
  digest: string,
  reason: OcrFailureReason,
  message: string,
  analysedAt: string,
): OcrResult {
  return {
    doc_id: docId,
    sha256: digest,
    adapter: 'local',
    adapter_version: adapterVersion(),
    source: 'none',
    pages: [],
    failure: { reason, message },
    analysed_at: analysedAt,
  };
}

export class LocalOcrAdapter implements OcrAdapter {
  readonly name = 'local';

  constructor(
    private readonly repoRoot: string,
    /** Fan-out width — AMT-65. `<= 1` keeps the original single-worker path. */
    private readonly concurrency: number = 1,
  ) {}

  async analyze(path: string, docId: string): Promise<OcrResult> {
    const analysedAt = new Date().toISOString();
    const bytes = existsSync(path) ? new Uint8Array(readFileSync(path)) : new Uint8Array(0);
    const digest = sha256Of(bytes);

    // A page image, not a PDF — the XFUND benchmark ships JPEGs (R2.T2). There
    // is no text layer to prefer, so this goes straight to recognition, through
    // the *same* normaliser the vision adapter uses. Reading a different number
    // of pixels than the engine it is being compared against would make R9b's
    // A/B table meaningless, and the cap is not a choice either engine gets to
    // make for itself.
    if (isPageImage(path)) {
      if (bytes.byteLength === 0) {
        return failed(docId, digest, 'empty_file', 'file is zero bytes', analysedAt);
      }
      try {
        const normalised = await normalisePageImage(bytes, mimeForImage(path));
        return {
          doc_id: docId,
          sha256: digest,
          adapter: this.name,
          adapter_version: adapterVersion(),
          source: 'tesseract',
          pages: await recogniseImage(normalised.bytes, normalised.height, this.repoRoot),
          failure: null,
          analysed_at: analysedAt,
        };
      } catch (error) {
        //  is a *document* failure, not an engine failure: the
        // bytes are not an image. Calling it 'ocr_engine_unavailable' would send
        // an operator to check tesseract over a corrupt file.
        if (error instanceof UndecodableImage) {
          return failed(docId, digest, 'corrupt', error.message, analysedAt);
        }
        const reason: OcrFailureReason =
          error instanceof OcrFailure ? error.reason : 'ocr_engine_unavailable';
        return failed(docId, digest, reason, (error as Error).message, analysedAt);
      }
    }

    const opened = await openPdf(bytes);
    if (!opened.ok) {
      const reason: OcrFailureReason =
        opened.failure.kind === 'empty'
          ? 'empty_file'
          : opened.failure.kind === 'password_protected'
            ? 'password_protected'
            : 'corrupt';
      return failed(docId, digest, reason, opened.failure.message, analysedAt);
    }

    const pageCount = opened.document.numPages;
    if (pageCount > MAX_PAGES) {
      await opened.release();
      return failed(
        docId,
        digest,
        'too_many_pages',
        `${pageCount} pages: a Verwaltungsakt is not a ${pageCount}-page bundle (limit ${MAX_PAGES})`,
        analysedAt,
      );
    }

    // The document stays open across both the text-layer probe and, when it
    // finds nothing, the tesseract fallback below — P9. Previously each path
    // opened and parsed the PDF from scratch (two full opens, two buffer
    // copies, per scanned document); now there is exactly one, released once
    // here regardless of which branch runs, throws, or returns.
    try {
      const extracted = await extractDocumentText(opened.document);
      const layerLength = extracted.map((page) => page.text).join('').trim().length;

      if (layerLength > 0) {
        // Inside a try for the same reason the tesseract path below is: the
        // shape of the text layer is chosen by the document, and F3's rule is
        // that a file this adapter cannot read comes back as a named reason
        // rather than throwing past the pipeline boundary. `textLayerPages`
        // groups lines into regions, so a pathological page is its problem,
        // not the run's.
        try {
          return {
            doc_id: docId,
            sha256: digest,
            adapter: this.name,
            adapter_version: adapterVersion(),
            source: 'text_layer',
            pages: textLayerPages(extracted),
            failure: null,
            analysed_at: analysedAt,
          };
        } catch (error) {
          const reason: OcrFailureReason =
            error instanceof OcrFailure ? error.reason : 'ocr_engine_unavailable';
          return failed(docId, digest, reason, (error as Error).message, analysedAt);
        }
      }

      try {
        return {
          doc_id: docId,
          sha256: digest,
          adapter: this.name,
          adapter_version: adapterVersion(),
          source: 'tesseract',
          pages: await recognisePages(opened.document, this.repoRoot, this.concurrency),
          failure: null,
          analysed_at: analysedAt,
        };
      } catch (error) {
        const reason: OcrFailureReason =
          error instanceof OcrFailure ? error.reason : 'ocr_engine_unavailable';
        return failed(docId, digest, reason, (error as Error).message, analysedAt);
      }
    } finally {
      await opened.release();
    }
  }
}
