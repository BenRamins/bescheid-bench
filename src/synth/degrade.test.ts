import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildAdversarialFiles, ADVERSARIAL_PAGE_COUNT } from './adversarial.ts';
import { corpusPath, sha256 } from './generate.ts';
import { extractDocumentText, openPdf } from '../ocr/pdfjs.ts';
import { degradeDocument, degradeParameters, MAX_ROTATION_DEGREES } from './raster.ts';
import { resolveConfig } from '../meta/config.ts';
import { assignSplit, splitKeyFor } from '../corpus/split.ts';

const config = resolveConfig();

async function textLengthOf(bytes: Uint8Array): Promise<number> {
  const opened = await openPdf(bytes);
  if (!opened.ok) return -1;
  const pages = await extractDocumentText(opened.document);
  await opened.release();
  return pages.map((p) => p.text).join('').length;
}

describe('degraded tier', () => {
  it('produces a PDF with no extractable text layer', async () => {
    const clean = new Uint8Array(readFileSync(corpusPath(config, 'syn-1-000')));
    const degraded = await degradeDocument(clean, 1, 0);

    expect(await textLengthOf(clean)).toBeGreaterThan(100);
    expect(await textLengthOf(degraded)).toBe(0);
  });

  it('is byte-reproducible for a given seed and index', async () => {
    const clean = new Uint8Array(readFileSync(corpusPath(config, 'syn-1-003')));
    const first = await degradeDocument(clean, 1, 3);
    const second = await degradeDocument(clean, 1, 3);
    expect(sha256(first)).toBe(sha256(second));
  });

  it('keeps rotation inside the range the spec names', () => {
    for (let index = 0; index < 24; index++) {
      const { rotationDegrees, stamp } = degradeParameters(1, index);
      expect(Math.abs(rotationDegrees)).toBeLessThanOrEqual(MAX_ROTATION_DEGREES);
      expect(stamp.alpha).toBeGreaterThan(0);
      expect(stamp.alpha).toBeLessThan(1);
      // The stamp covers part of the letterhead, never the whole page.
      expect(stamp.x + stamp.width).toBeLessThan(0.8);
      expect(stamp.y).toBeLessThan(0.1);
    }
  });

  it('damages different documents differently', () => {
    const a = degradeParameters(1, 0);
    const b = degradeParameters(1, 1);
    expect(a.rotationDegrees).not.toBe(b.rotationDegrees);
  });
});

describe('adversarial files', () => {
  it('emits exactly three unusable files, each failing for its own reason', async () => {
    const files = await buildAdversarialFiles(1);
    expect(files).toHaveLength(3);
    expect(new Set(files.map((f) => f.reason)).size).toBe(3);
  });

  it('produces a zero-byte file that cannot be opened', async () => {
    const [empty] = await buildAdversarialFiles(1);
    const opened = await openPdf(empty!.bytes);
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.failure.kind).toBe('empty');
  });

  it('produces a genuinely password-protected file', async () => {
    const [, encrypted] = await buildAdversarialFiles(1);
    const opened = await openPdf(encrypted!.bytes);
    expect(opened.ok).toBe(false);
    if (!opened.ok) expect(opened.failure.kind).toBe('password_protected');
  });

  it('produces a 300-page bundle that opens but is not one Verwaltungsakt', async () => {
    const [, , longform] = await buildAdversarialFiles(1);
    const opened = await openPdf(longform!.bytes);
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      expect(opened.document.numPages).toBe(ADVERSARIAL_PAGE_COUNT);
      await opened.release();
    }
  });
});

describe('split assignment for derived tiers', () => {
  it('keeps a degraded document in the same split as its clean parent', () => {
    expect(splitKeyFor('syn-1-000-degraded')).toBe('syn-1-000');
    for (let index = 0; index < 24; index++) {
      const base = `syn-1-${String(index).padStart(3, '0')}`;
      expect(assignSplit(`${base}-degraded`)).toBe(assignSplit(base));
    }
  });
});
