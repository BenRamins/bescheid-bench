import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type * as Pdfjs from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';

/**
 * The one place pdfjs-dist is loaded.
 *
 * Node needs the legacy build, and the standard-font data has to be pointed at
 * explicitly or every page render silently loses its Helvetica metrics. Both the
 * OCR adapter and the corpus generator's rasteriser go through here so neither
 * can drift from the other.
 */

const require = createRequire(import.meta.url);

let cached: typeof Pdfjs | undefined;

export async function loadPdfjs(): Promise<typeof Pdfjs> {
  cached ??= (await import('pdfjs-dist/legacy/build/pdf.mjs')) as typeof Pdfjs;
  return cached;
}

let cachedFontDataUrl: string | undefined;

/**
 * Absolute path to the standard-font data shipped inside pdfjs-dist.
 *
 * `require.resolve` does real filesystem work for an answer that is a process
 * constant. Memoised with the same `cached ??=` idiom as `loadPdfjs` above.
 */
export function standardFontDataUrl(): string {
  cachedFontDataUrl ??= join(
    dirname(dirname(dirname(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')))),
    'standard_fonts',
  ) + '/';
  return cachedFontDataUrl;
}

export interface PdfOpenFailure {
  kind: 'password_protected' | 'corrupt' | 'empty';
  message: string;
}

export type PdfOpenResult =
  | { ok: true; document: PDFDocumentProxy; release: () => Promise<void> }
  | { ok: false; failure: PdfOpenFailure };

/**
 * Open a PDF, turning every failure into a value.
 *
 * F3 spec rule 4: a file that cannot be opened returns a named reason and never
 * throws past the pipeline boundary. The adversarial tier exists to prove it.
 */
export async function openPdf(bytes: Uint8Array): Promise<PdfOpenResult> {
  if (bytes.byteLength === 0) {
    return { ok: false, failure: { kind: 'empty', message: 'file is zero bytes' } };
  }

  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({
    // pdfjs takes ownership of the buffer it is handed and detaches it, which
    // would silently zero the caller's array. The synthetic-corpus generator
    // reads a document's bytes more than once (the clean tier is emitted from
    // the same buffer the degraded tier is rasterised from), so the copy is
    // the contract rather than a precaution there. The OCR path
    // (src/ocr/local.ts) no longer opens a document twice from the same
    // bytes — P9 folded its second open into the first — but the copy stays
    // cheap and correct for every caller regardless.
    data: Uint8Array.prototype.slice.call(bytes),
    standardFontDataUrl: standardFontDataUrl(),
    useSystemFonts: false,
    verbosity: 0,
  });
  try {
    const document = await task.promise;
    return { ok: true, document, release: () => task.destroy() };
  } catch (error) {
    void task.destroy().catch(() => undefined);
    const name = (error as { name?: string }).name ?? '';
    const message = (error as Error).message ?? String(error);
    if (name === 'PasswordException' || /password/i.test(message)) {
      return {
        ok: false,
        failure: { kind: 'password_protected', message: 'a password is required to open the file' },
      };
    }
    return { ok: false, failure: { kind: 'corrupt', message } };
  }
}

export interface ExtractedTextItem {
  text: string;
  /** Character offset of this item inside the page text. */
  start: number;
  end: number;
  /** PDF user-space coordinates: origin bottom-left. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ExtractedPageText {
  /** Page number, 1-based. */
  number: number;
  text: string;
  items: ExtractedTextItem[];
  /** Page size in PDF points, for turning a y coordinate into a page fraction. */
  pageWidth: number;
  pageHeight: number;
}

/**
 * Extract a page's text layer, preserving line breaks so downstream regex work
 * sees the document roughly as a reader would.
 */
export async function extractPageText(
  document: PDFDocumentProxy,
  pageNumber: number,
): Promise<ExtractedPageText> {
  const page = await document.getPage(pageNumber);
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent();

  const parts: string[] = [];
  const items: ExtractedTextItem[] = [];
  let offset = 0;

  for (const raw of content.items) {
    if (!('str' in raw)) continue;
    const value = raw.str;
    const transform = Array.isArray(raw.transform) ? raw.transform : [];
    if (value !== '') {
      items.push({
        text: value,
        start: offset,
        end: offset + value.length,
        x: Number(transform[4] ?? 0),
        y: Number(transform[5] ?? 0),
        width: Number(raw.width ?? 0),
        height: Number(raw.height ?? 0),
      });
      parts.push(value);
      offset += value.length;
    }
    if (raw.hasEOL) {
      parts.push('\n');
      offset += 1;
    }
  }

  return {
    number: pageNumber,
    text: parts.join(''),
    items,
    pageWidth: viewport.width,
    pageHeight: viewport.height,
  };
}

export async function extractDocumentText(document: PDFDocumentProxy): Promise<ExtractedPageText[]> {
  const pages: ExtractedPageText[] = [];
  for (let n = 1; n <= document.numPages; n++) {
    pages.push(await extractPageText(document, n));
  }
  return pages;
}
