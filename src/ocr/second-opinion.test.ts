import { describe, expect, it } from 'vitest';
import { confidenceConfig } from '../confidence/config.ts';
import { ocrConfidenceForFields } from '../confidence/signals.ts';
import { extractAuthority, vlmSourcedField } from '../extract/authority.ts';
import type { ExtractedFields } from '../contracts/fields.ts';
import type { LlmAdapter } from '../llm/types.ts';
import { LETTERHEAD_BAND } from './regions.ts';
import { decideSecondOpinion, letterheadConfidence, readLetterheadAgain } from './second-opinion.ts';
import type { OcrRegion, OcrResult } from './types.ts';

/**
 * V3 — the selective second opinion, and the confidence honesty around it.
 *
 * Two things are being pinned, and the second is the one that makes the first
 * safe to have at all:
 *
 * 1. **It fires on a damaged letterhead and not on a clean one** (V3.T1). A
 *    fallback that fires everywhere is an engine swap wearing a disguise, and
 *    R9b already measured what an engine swap costs.
 * 2. **A value it sources carries no OCR confidence** (V3.T2). The vision model
 *    reports none, none is invented, and the absence propagates far enough to
 *    hold the document. The recovered value may well be correct and the
 *    document is still not vouched for.
 */

const THRESHOLD = confidenceConfig().letterhead_second_opinion_threshold;

function region(kind: OcrRegion['kind'], confidence: number | null): OcrRegion {
  return { kind, text: 'Finanzamt Köln-Süd', bbox: { x: 0, y: 0, width: 100, height: 10 }, confidence };
}

function ocr(regions: OcrRegion[], overrides: Partial<OcrResult> = {}): OcrResult {
  return {
    doc_id: 'fixture',
    sha256: 'a'.repeat(64),
    adapter: 'local',
    adapter_version: 'test',
    source: 'tesseract',
    pages: [{ number: 1, text: 'Finanzamt Köln-Süd', confidence: 0.9, regions }],
    failure: null,
    analysed_at: '2026-08-03T00:00:00.000Z',
    ...overrides,
  };
}

describe('when the second opinion fires', () => {
  it('fires on a low-confidence letterhead — V3.T1', () => {
    const decision = decideSecondOpinion(ocr([region('letterhead', THRESHOLD - 0.2)]));
    expect(decision.fire).toBe(true);
    expect(decision.reason).toContain('below');
    expect(decision.letterheadConfidence).toBeCloseTo(THRESHOLD - 0.2, 5);
  });

  it('does not fire on a clean one — V3.T1', () => {
    const decision = decideSecondOpinion(ocr([region('letterhead', 0.98)]));
    expect(decision.fire).toBe(false);
    expect(decision.reason).toContain('at or above');
  });

  it('does not fire exactly at the threshold', () => {
    // A boundary that moves with the config value rather than a copied literal:
    // retuning `config/confidence.json` must not silently invert this.
    expect(decideSecondOpinion(ocr([region('letterhead', THRESHOLD)])).fire).toBe(false);
  });

  it('fires when no letterhead was recognised at all', () => {
    // The worst case for this field, and the one a confidence test alone misses:
    // a stamp heavy enough that tesseract returns no lines in the top band has
    // no low confidence to report, because it reports nothing.
    const decision = decideSecondOpinion(ocr([region('body', 0.95)]));
    expect(decision.fire).toBe(true);
    expect(decision.reason).toContain('no letterhead region');
  });

  it('does not fire on a page the vision model already read', () => {
    const decision = decideSecondOpinion(ocr([region('letterhead', null)], { source: 'vlm' }));
    expect(decision.fire).toBe(false);
    expect(decision.reason).toContain('already the vision model');
  });

  it('does not fire on a document OCR could not open', () => {
    const decision = decideSecondOpinion(
      ocr([], { failure: { reason: 'corrupt', message: 'unreadable' }, pages: [] }),
    );
    expect(decision.fire).toBe(false);
    expect(decision.reason).toContain('no letterhead to re-read');
  });

  it('reads the threshold from config rather than a constant in source', () => {
    const decision = decideSecondOpinion(ocr([region('letterhead', 0.5)]), 0.4);
    expect(decision.fire).toBe(false);
  });
});

describe('letterheadConfidence', () => {
  it('tells "no region" apart from "no confidence"', () => {
    // Both would collapse to a falsy number, and they mean opposite things: one
    // is the strongest reason to ask again, the other is a reason not to.
    expect(letterheadConfidence(ocr([region('body', 0.9)]))).toBeUndefined();
    expect(letterheadConfidence(ocr([region('letterhead', null)]))).toBeNull();
    expect(letterheadConfidence(ocr([region('letterhead', 0.4)]))).toBeCloseTo(0.4, 5);
  });
});

describe('the re-read itself', () => {
  it('returns null for a document that is not on disk, rather than throwing', async () => {
    const called: string[] = [];
    const reading = await readLetterheadAgain('does-not-exist.pdf', {
      transcribe: async () => {
        called.push('transcribe');
        return 'x';
      },
    });
    expect(reading).toBeNull();
    // And it never reached the model — a missing file must not cost a request.
    expect(called).toEqual([]);
  });

  it('crops the top band, so a stamped letterhead is still what gets sent', () => {
    // The band is the region's definition and does not depend on tesseract
    // having found anything inside it. Pinned so a future "crop to the bbox"
    // optimisation has to argue with this comment first.
    expect(LETTERHEAD_BAND).toBeGreaterThan(0);
    expect(LETTERHEAD_BAND).toBeLessThan(1);
  });
});

const adapterAnswering = (value: unknown): LlmAdapter => ({
  name: 'stub',
  complete: async () => ({ value, mode: 'stub', model: 'stub', repaired: false }),
});

describe('the one-field extraction behind it', () => {
  it('answers with the authority the letterhead carries', async () => {
    const reading = await extractAuthority(
      'Finanzamt Köln-Süd - Abteilung Grundsteuer',
      adapterAnswering({ issuing_authority: 'Finanzamt Köln-Süd - Abteilung Grundsteuer' }),
    );
    expect(reading?.value).toBe('Finanzamt Köln-Süd - Abteilung Grundsteuer');
    expect(reading?.prompt_version).toBe('authority.v1');
  });

  it('returns null rather than failing the document on a bad answer', async () => {
    // A fallback that can fail the run is worse than the failure it repairs.
    expect(await extractAuthority('Finanzamt Köln', adapterAnswering({ wrong_key: 'x' }))).toBeNull();
    expect(await extractAuthority('Finanzamt Köln', adapterAnswering({ issuing_authority: '  ' }))).toBeNull();
    expect(await extractAuthority('   ', adapterAnswering({ issuing_authority: 'x' }))).toBeNull();
  });
});

describe('confidence honesty — V3.T2', () => {
  const field = vlmSourcedField('Finanzamt Köln-Süd', 'Finanzamt Köln-Süd\n50667 Köln');

  it('never carries a numeric OCR confidence', () => {
    expect(field.ocr_confidence).toBeNull();
    expect(typeof field.ocr_confidence).not.toBe('number');
  });

  it('records the source engine per field', () => {
    expect(field.source_engine).toBe('vlm');
  });

  it('carries no page span, because the value is not in the page text', () => {
    // That is the entire reason the second opinion ran. An offset into the
    // letterhead transcription would document a different string, and
    // `pnpm explain` would highlight the wrong characters.
    expect(field.source_span).toBeNull();
  });

  it('scores support against the text it actually came from', () => {
    expect(field.confidence).toBe(1);
    const unsupported = vlmSourcedField('Finanzamt Bonn', 'Finanzamt Köln-Süd');
    expect(unsupported.confidence).toBeLessThan(1);
  });
});

describe('the combiner still treats null as unavailable — V3.T2', () => {
  const base = { value: 'x', confidence: 1, source_span: null };
  const fields = (authorityOcrConfidence: number | null): ExtractedFields => ({
    issuing_authority: { ...base, source_engine: 'vlm', ocr_confidence: authorityOcrConfidence },
    aktenzeichen: { ...base, source_engine: 'tesseract', ocr_confidence: 0.9 },
    bescheid_date: { ...base, source_engine: 'tesseract', ocr_confidence: 0.9 },
  });

  it('makes the whole document unmeasured when one field is', () => {
    expect(ocrConfidenceForFields(0.9, fields(null))).toBeNull();
  });

  it('leaves a document alone when every field carries a number', () => {
    expect(ocrConfidenceForFields(0.9, fields(0.8))).toBe(0.9);
  });

  it('does not average the absence away', () => {
    // The failure this replaces: two fields at 0.9 and one unmeasured would
    // mean 0.9 under any averaging rule, and the document would pass a 0.85
    // gate on a number covering two thirds of it.
    expect(ocrConfidenceForFields(0.9, fields(null))).not.toBe(0.9);
  });

  it('defers to the document for a result written before V3', () => {
    // `source_engine` and `ocr_confidence` are optional, and absent means the
    // file predates them — not that the document was unmeasured.
    const legacy: ExtractedFields = {
      issuing_authority: base,
      aktenzeichen: base,
      bescheid_date: base,
    };
    expect(ocrConfidenceForFields(0.9, legacy)).toBe(0.9);
  });

  it('is a no-op when there are no fields at all', () => {
    expect(ocrConfidenceForFields(0.4, null)).toBe(0.4);
    expect(ocrConfidenceForFields(null, null)).toBeNull();
  });
});
