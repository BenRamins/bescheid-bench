import { afterAll, describe, expect, it } from 'vitest';
import { processDocument } from './pipeline.ts';
import { analyzeDocument } from '../ocr/analyze.ts';
import { shutdownOcr } from '../ocr/local.ts';
import { decideSecondOpinion } from '../ocr/second-opinion.ts';
import { readManifest } from '../corpus/manifest.ts';
import { resolveConfig } from '../meta/config.ts';
import { unavailableSignals } from '../confidence/signals.ts';
import { wouldPass } from '../gate/gate.ts';
import type { JsonSchema, LlmAdapter, LlmCompletion } from '../llm/types.ts';

/**
 * V3.T1 and V3.T2, end to end through `processDocument`.
 *
 * The unit tests in `src/ocr/second-opinion.test.ts` prove the trigger, the
 * replacement field and the combiner in isolation. This proves the **wiring**,
 * which is where the interesting failures live: that the trigger is consulted at
 * all, that its output reaches exactly one field, that the other two are
 * untouched, and that the document is still held afterwards.
 *
 * The vision model is injected. Nothing here loads a model or opens a socket —
 * a test that needed a multi-gigabyte model served would not run in the suite,
 * and this behaviour has to be checked on every commit rather than on the days
 * a model happens to be up.
 */

const config = resolveConfig();
const manifest = readManifest();

afterAll(async () => {
  await shutdownOcr();
});

/** Answers the three-field schema, then the one-field one. */
function adapter(): LlmAdapter & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    name: 'scripted',
    prompts,
    complete: async (prompt: string, _schema: JsonSchema): Promise<LlmCompletion> => {
      prompts.push(prompt);
      const value = prompt.includes('BEGIN LETTERHEAD')
        ? { issuing_authority: 'Finanzamt Zweitmeinung' }
        : {
            issuing_authority: 'Finai',
            aktenzeichen: '068/297/43699',
            bescheid_date: '23.04.2025',
          };
      return { value, mode: 'scripted', model: 'scripted', repaired: false };
    },
  };
}

const degraded = manifest.documents.find((row) => row.tier === 'degraded');
const clean = manifest.documents.find((row) => row.tier === 'clean');

describe('the second opinion through the pipeline', () => {
  it('has a degraded and a clean document to work with', () => {
    // Guards every assertion below from passing vacuously on a corpus that did
    // not generate.
    expect(degraded).toBeDefined();
    expect(clean).toBeDefined();
  });

  it('fires on a degraded letterhead and replaces exactly one field', async () => {
    const calls: string[] = [];
    const llm = adapter();
    const outcome = await processDocument(degraded!.doc_id, {
      config,
      manifest,
      adapter: llm,
      secondOpinion: {
        enabled: true,
        transcribe: async (image) => {
          calls.push(`transcribe:${image.byteLength}`);
          return 'Finanzamt Zweitmeinung\n50667 Köln';
        },
      },
      dryRun: true,
    });

    const result = outcome.result;
    expect(result).not.toBeNull();
    expect(calls).toHaveLength(1);

    // The one field it is allowed to touch.
    expect(result!.fields?.issuing_authority.value).toBe('Finanzamt Zweitmeinung');
    expect(result!.fields?.issuing_authority.source_engine).toBe('vlm');
    expect(result!.fields?.issuing_authority.ocr_confidence).toBeNull();

    // And the two it is not. These keep tesseract's reading, its engine marker
    // and its confidence — a fallback that quietly rewrote the Aktenzeichen
    // would be an engine swap with extra steps.
    expect(result!.fields?.aktenzeichen.source_engine).toBe('tesseract');
    expect(typeof result!.fields?.aktenzeichen.ocr_confidence).toBe('number');
    expect(result!.fields?.bescheid_date.source_engine).toBe('tesseract');
  });

  it('holds the document anyway — V3.T2', async () => {
    const outcome = await processDocument(degraded!.doc_id, {
      config,
      manifest,
      adapter: adapter(),
      secondOpinion: {
        enabled: true,
        transcribe: async () => 'Finanzamt Zweitmeinung\n50667 Köln',
      },
      dryRun: true,
    });

    // The recovered value may be perfectly correct. The scan behind it was
    // never scored, so the document is not vouched for.
    expect(outcome.result?.signals.ocr).toBeNull();
    expect(outcome.result?.gate_decision).toBe('needs_review');

    // Asserted on the signal, not on the wording of `gate_reason`. An
    // unavailable OCR signal makes `admits()` return false whatever else is
    // wrong with the document, and on this fixture something else is: the stub
    // authority is not in the registry, so the deadline reason wins the prose.
    // Pinning the string would make this test pass or fail on which of two
    // independent holds happened to be phrased first.
    const unavailable = unavailableSignals(outcome.result!.signals);
    expect(unavailable).toContain('ocr');
    // Threshold 0 and a resolved deadline: everything else that could hold this
    // document is neutralised, so a `false` here can only be the unavailable
    // OCR signal.
    expect(wouldPass(outcome.result!.document_confidence, 'resolved', 0, unavailable)).toBe(false);
  });

  it('does not fire on a clean letterhead — V3.T1', async () => {
    const { result: ocr } = await analyzeDocument(clean!.doc_id, { config, manifest });
    // The premise of the assertion, stated rather than assumed: this document's
    // letterhead really is above the threshold.
    expect(decideSecondOpinion(ocr).fire).toBe(false);

    const calls: string[] = [];
    const outcome = await processDocument(clean!.doc_id, {
      config,
      manifest,
      adapter: adapter(),
      secondOpinion: {
        enabled: true,
        transcribe: async () => {
          calls.push('transcribe');
          return 'should not be reached';
        },
      },
      dryRun: true,
    });

    expect(calls).toEqual([]);
    expect(outcome.result?.fields?.issuing_authority.source_engine).not.toBe('vlm');
    expect(typeof outcome.result?.fields?.issuing_authority.ocr_confidence).toBe('number');
  });

  it('is off unless asked, and leaves a degraded document exactly as before', async () => {
    const calls: string[] = [];
    const outcome = await processDocument(degraded!.doc_id, {
      config,
      manifest,
      adapter: adapter(),
      dryRun: true,
    });
    expect(calls).toEqual([]);
    // tesseract's damaged reading, unrepaired — the pre-V3 behaviour every
    // published figure in this repo was measured under.
    expect(outcome.result?.fields?.issuing_authority.value).toBe('Finai');
    expect(outcome.result?.fields?.issuing_authority.source_engine).toBe('tesseract');
    expect(outcome.result?.signals.ocr).not.toBeNull();
  });

  it('keeps tesseract’s answer when no vision model is served at all', async () => {
    // The ordinary state of a machine that has not loaded one. `createVlmAdapter`
    // raises here rather than returning null, and that must cost the fallback
    // rather than the document — otherwise turning the flag on would make the
    // pipeline fail closed on every machine without a vision model.
    const outcome = await processDocument(degraded!.doc_id, {
      config: { ...config, ocrVlmModel: 'no-such-model/nowhere', ocrVlmBaseUrl: '' },
      manifest,
      adapter: adapter(),
      secondOpinion: { enabled: true },
      dryRun: true,
    });

    expect(outcome.result).not.toBeNull();
    expect(outcome.result?.fields?.issuing_authority.value).toBe('Finai');
    expect(outcome.result?.fields?.issuing_authority.source_engine).toBe('tesseract');
    // And the document is gated on a measured OCR confidence, exactly as it
    // would have been with the flag off.
    expect(outcome.result?.signals.ocr).not.toBeNull();
  });

  it('keeps tesseract’s answer when the vision model cannot be reached', async () => {
    const outcome = await processDocument(degraded!.doc_id, {
      config,
      manifest,
      adapter: adapter(),
      secondOpinion: {
        enabled: true,
        transcribe: async () => {
          throw new Error('vision model unreachable');
        },
      },
      dryRun: true,
    });

    // A fallback that takes the run down is worse than the failure it repairs.
    expect(outcome.result).not.toBeNull();
    expect(outcome.result?.fields?.issuing_authority.value).toBe('Finai');
    expect(outcome.result?.fields?.issuing_authority.source_engine).toBe('tesseract');
  });
});
