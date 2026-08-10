import { existsSync, rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import {
  analyzeDocument,
  cachePathFor,
  documentPath,
  readCachedOcr,
  selectOcrAdapter,
} from './analyze.ts';
import { LocalOcrAdapter, MAX_PAGES, TEXT_LAYER_CONFIDENCE, shutdownOcr } from './local.ts';
import { resolveConfig } from '../meta/config.ts';
import { OcrResultSchema, ocrConfidence, ocrText, type OcrAdapter, type OcrResult } from './types.ts';

const config = resolveConfig();

afterAll(async () => {
  await shutdownOcr();
});

describe('adapter selection', () => {
  it('resolves OCR_ADAPTER to the local implementation', () => {
    expect(selectOcrAdapter(config).name).toBe('local');
  });

  // AMT-45: config.ts no longer validates the adapter name — an unregistered
  // one must still fall back to `local` rather than crash an unattended run.
  it('treats an unrecognised OCR_ADAPTER name as local', () => {
    expect(selectOcrAdapter({ ...config, ocrAdapter: 'azure' }).name).toBe('local');
  });
});

describe('text-layer extraction', () => {
  it('returns a page with non-empty text and a numeric confidence', async () => {
    const { result } = await analyzeDocument('syn-1-000', { config });
    expect(OcrResultSchema.safeParse(result).success).toBe(true);
    expect(result.source).toBe('text_layer');
    expect(result.pages).toHaveLength(1);
    expect(result.pages[0]!.text.length).toBeGreaterThan(100);
    expect(typeof result.pages[0]!.confidence).toBe('number');
    expect(result.pages[0]!.confidence).toBe(TEXT_LAYER_CONFIDENCE);
    expect(result.failure).toBeNull();
  });

  it('maps the page into letterhead, body and remedy regions', async () => {
    const { result } = await analyzeDocument('syn-1-000', { config });
    const kinds = result.pages.flatMap((page) => page.regions).map((region) => region.kind);
    expect(kinds).toContain('letterhead');
    expect(kinds).toContain('body');
    expect(kinds).toContain('remedy');

    const remedy = result.pages
      .flatMap((page) => page.regions)
      .find((region) => region.kind === 'remedy')!;
    expect(remedy.text).toMatch(/Rechtsbehelfsbelehrung/);
    expect(remedy.bbox.width).toBeGreaterThan(0);
  });
});

describe('recognition on the degraded tier', () => {
  it('reads a page that has no text layer at all', async () => {
    const { result } = await analyzeDocument('syn-1-000-degraded', { config });
    expect(result.source).toBe('tesseract');
    expect(result.pages[0]!.text.length).toBeGreaterThan(50);
    expect(result.pages[0]!.confidence).toBeGreaterThan(0);
    expect(result.pages[0]!.confidence).toBeLessThan(TEXT_LAYER_CONFIDENCE);
  });

  it('reports a confidence below the clean tier even when it reads well', async () => {
    const clean = (await analyzeDocument('syn-1-002', { config })).result;
    const degraded = (await analyzeDocument('syn-1-002-degraded', { config })).result;
    // Both are tesseract/text-layer, so both report a number — R9a.T3’s null
    // case belongs to the VLM arm and is asserted in src/ocr/vlm.test.ts.
    expect(ocrConfidence(degraded)).toBeLessThan(ocrConfidence(clean) ?? 0);
  });
});

describe('the cache', () => {
  it('serves a second analysis without calling the adapter', async () => {
    let calls = 0;
    const counting: OcrAdapter = {
      name: 'counting',
      analyze: async (path, docId) => {
        calls += 1;
        return new LocalOcrAdapter(config.repoRoot).analyze(path, docId);
      },
    };

    const first = await analyzeDocument('syn-1-004', { config, adapter: counting, fresh: true });
    expect(first.cacheHit).toBe(false);
    expect(calls).toBe(1);

    const second = await analyzeDocument('syn-1-004', { config, adapter: counting });
    expect(second.cacheHit).toBe(true);
    expect(calls).toBe(1);
  });

  it('is keyed by the document hash, not by its id', async () => {
    const { result } = await analyzeDocument('syn-1-006', { config });
    expect(readCachedOcr(config, 'syn-1-006', result.sha256)).not.toBeNull();
    expect(readCachedOcr(config, 'syn-1-006', 'f'.repeat(64))).toBeNull();
  });

  it('ignores a cache file that does not parse', async () => {
    const path = cachePathFor(config, 'syn-1-008');
    await analyzeDocument('syn-1-008', { config });
    expect(existsSync(path)).toBe(true);
    rmSync(path, { force: true });
    expect(readCachedOcr(config, 'syn-1-008', 'a'.repeat(64))).toBeNull();
  });
});

describe('files that cannot be read', () => {
  const cases: [string, string][] = [
    ['adversarial-1-empty', 'empty_file'],
    ['adversarial-1-encrypted', 'password_protected'],
    ['adversarial-1-longform', 'too_many_pages'],
  ];

  it.each(cases)('returns a named reason for %s rather than throwing', async (docId, reason) => {
    const { result } = await analyzeDocument(docId, { config });
    expect(result.failure).not.toBeNull();
    expect(result.failure!.reason).toBe(reason);
    expect(result.failure!.message).not.toBe('');
    expect(ocrText(result)).toBe('');
    expect(ocrConfidence(result)).toBe(0);
  });

  it('gives the three adversarial files three distinct reasons', async () => {
    const reasons = new Set<string>();
    for (const [docId] of cases) {
      const { result } = await analyzeDocument(docId, { config });
      reasons.add(result.failure!.reason);
    }
    expect(reasons.size).toBe(3);
  });

  it('refuses a bundle longer than a Verwaltungsakt can be', async () => {
    const { result } = await analyzeDocument('adversarial-1-longform', { config });
    expect(result.failure!.message).toContain(String(MAX_PAGES));
  });

  it('never throws past the pipeline boundary for a missing file', async () => {
    const adapter = new LocalOcrAdapter(config.repoRoot);
    const result: OcrResult = await adapter.analyze(
      documentPath(config, 'does-not-exist'),
      'does-not-exist',
    );
    expect(result.failure!.reason).toBe('empty_file');
  });
});
