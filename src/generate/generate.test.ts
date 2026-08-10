import { describe, expect, it } from 'vitest';
import type { PipelineResult } from '../contracts/result.ts';
import { LlmUnavailable, type JsonSchema, type LlmAdapter, type LlmCompletion } from '../llm/types.ts';
import { BRANCHES } from '../rules/deadline.ts';
import {
  buildGenerationInput,
  composeDraft,
  generateForResult,
  GENERATE_PROMPT_VERSION,
  GENERATION_ANSWER,
  GENERATION_JSON_SCHEMA,
  subjectLine,
  withoutLengthBounds,
} from './generate.ts';

/**
 * G1 — generation, and the two properties that decide whether it is safe to
 * ship: the draft carries the extracted identifiers verbatim, and a held
 * document produces no summary at all.
 *
 * Every adapter here is a stub. The suite must stay green with no model running
 * (F5.S1.T3), and a test whose assertion depends on what a 35B model chose to
 * write this afternoon is not a test.
 */

const AKTENZEICHEN = '143 271 50815';
const BESCHEID_DATE = '2025-04-23';

const subSignal = { value: 1, checks: [], failing: [] };

function result(overrides: Partial<PipelineResult> = {}): PipelineResult {
  const field = (value: string) => ({ value, confidence: 0.98, source_span: null });
  return {
    doc_id: 'syn-1-000',
    sha256: 'a'.repeat(64),
    split: 'dev',
    tier: 'clean',
    doctype: 'grundsteuer_messbetrag',
    doctype_reason: 'the letterhead names a Finanzamt and the heading is a Messbescheid',
    fields: {
      issuing_authority: field('Finanzamt Köln-Süd - Abteilung Grundsteuer'),
      aktenzeichen: field(AKTENZEICHEN),
      bescheid_date: field(BESCHEID_DATE),
    },
    deadline_end: '2025-05-28',
    deadline_status: 'resolved',
    rule_applied: '§ 355 AO — one month from service',
    service_assumption: 'ordinary_post',
    service_date: '2025-04-26',
    steps: [],
    bundesland: 'Nordrhein-Westfalen',
    unresolved_reason: null,
    checks: [],
    signals: {
      ocr: 0.98,
      schema: 1,
      rules: {
        value: 1,
        format: subSignal,
        registry: subSignal,
        plausibility: subSignal,
        support: subSignal,
        completeness: subSignal,
      },
    },
    document_confidence: 0.98,
    gate_decision: 'auto',
    gate_reason: 'confidence 0.98 meets the threshold 0.85',
    gate_threshold: 0.85,
    provenance: {
      ocr_adapter: 'local',
      ocr_source: 'text_layer',
      ocr_confidence: 0.98,
      llm_adapter: 'stub',
      llm_mode: 'stub',
      model: 'stub',
      endpoint: null,
      prompt_version: 'extract.v2',
      repaired: false,
    },
    extracted_at: '2026-08-04T00:00:00.000Z',
    ...overrides,
  } as PipelineResult;
}

/**
 * A draft body that mentions neither the Aktenzeichen nor the Bescheiddatum.
 *
 * That absence is the point of G1.T2: if the composed draft still carries both,
 * they cannot have come from the model, and no future prompt change can quietly
 * make them depend on one.
 */
const BODY =
  'Sehr geehrte Damen und Herren,\n\nuns liegt ein Bescheid des Finanzamt Köln-Süd vor. ' +
  'Die Frist endet am 28.05.2025.\n\nMit freundlichen Grüßen';

function stubAdapter(
  answers: unknown[],
  overrides: Partial<LlmCompletion> = {},
): LlmAdapter & { prompts: string[] } {
  const prompts: string[] = [];
  let call = 0;
  return {
    name: 'stub',
    prompts,
    async complete(prompt: string, _schema: JsonSchema): Promise<LlmCompletion> {
      prompts.push(prompt);
      const value = answers[Math.min(call, answers.length - 1)];
      call += 1;
      return { value, mode: 'stub', model: 'stub-model', repaired: false, ...overrides };
    },
  };
}

const GOOD = {
  summary: 'Das Finanzamt hat den Grundsteuermessbetrag neu festgesetzt.',
  action_items: ['Prüfen Sie die Grundstücksdaten bis zum 28.05.2025.'],
  draft_body: BODY,
};

describe('generation', () => {
  it('produces a summary, action items and a draft for an admitted document', async () => {
    const outcome = await generateForResult(result(), {
      adapter: stubAdapter([GOOD]),
      pageText: 'Finanzamt Köln-Süd',
      now: () => '2026-08-04T12:00:00.000Z',
    });

    expect(outcome.status).toBe('generated');
    if (outcome.status !== 'generated') return;
    expect(outcome.document.summary).toContain('Grundsteuermessbetrag');
    expect(outcome.document.action_items).toHaveLength(1);
    expect(outcome.document.draft_reply).toContain('Sehr geehrte Damen und Herren');
  });

  it('records the prompt version on every result — G1.T1', async () => {
    const outcome = await generateForResult(result(), {
      adapter: stubAdapter([GOOD]),
      pageText: '',
    });
    expect(outcome.status).toBe('generated');
    if (outcome.status !== 'generated') return;
    expect(outcome.document.prompt_version).toBe(GENERATE_PROMPT_VERSION);
    expect(GENERATE_PROMPT_VERSION).toBe('generate.v2');
  });

  it('sends the versioned prompt, not an ad-hoc string', async () => {
    const adapter = stubAdapter([GOOD]);
    await generateForResult(result(), { adapter, pageText: 'SEITE' });
    // The rendered template, recognisable by a line only `prompts/generate.v2.md`
    // carries — so an accidental switch to another prompt version fails here.
    expect(adapter.prompts[0]).toContain('juristische Assistenzkraft');
    expect(adapter.prompts[0]).toContain('FAKTEN (geprüft, verbindlich)');
    expect(adapter.prompts[0]).toContain('Der Rechtsbehelf steht fest');
    expect(adapter.prompts[0]).toContain('SEITE');
  });

  describe('G1.T2 — the extracted identifiers travel verbatim', () => {
    it('puts both extracted values in the draft as substrings', async () => {
      const outcome = await generateForResult(result(), {
        adapter: stubAdapter([GOOD]),
        pageText: '',
      });
      expect(outcome.status).toBe('generated');
      if (outcome.status !== 'generated') return;

      expect(outcome.document.draft_reply).toContain(AKTENZEICHEN);
      expect(outcome.document.draft_reply).toContain(BESCHEID_DATE);
    });

    it('does so even though the model wrote neither of them', async () => {
      // The premise the assertion above rests on: the body is free of both, so
      // their presence in the draft is structural rather than luck.
      expect(BODY).not.toContain(AKTENZEICHEN);
      expect(BODY).not.toContain(BESCHEID_DATE);
    });

    it('carries the value the extractor produced, not a reformatted one', async () => {
      // A `bescheid_date` normalised to ISO by `extract.ts` must appear as ISO.
      // Prettifying it to `23.04.2025` here would make the draft say something
      // the result file does not, which is the whole failure G1.T2 forbids.
      const fields = result().fields!;
      expect(subjectLine(fields)).toContain(`Bescheid vom ${BESCHEID_DATE}`);
      expect(subjectLine(fields)).not.toContain('23.04.2025');
    });

    it('survives a model that writes a different Aktenzeichen', async () => {
      const wrong = { ...GOOD, draft_body: `${BODY}\n\nAktenzeichen: 999 999 99999` };
      const outcome = await generateForResult(result(), {
        adapter: stubAdapter([wrong]),
        pageText: '',
      });
      expect(outcome.status).toBe('generated');
      if (outcome.status !== 'generated') return;
      // The extracted one is still there, in the subject line, unaltered.
      expect(outcome.document.draft_reply).toContain(AKTENZEICHEN);
      expect(outcome.document.extracted.aktenzeichen).toBe(AKTENZEICHEN);
    });

    it('composeDraft is total over any body', () => {
      const fields = result().fields!;
      expect(composeDraft('', fields)).toContain(AKTENZEICHEN);
      expect(composeDraft('   \n  ', fields)).toContain(BESCHEID_DATE);
    });
  });

  describe('G1.T3 — a held document is not generated for at all', () => {
    const held = result({
      gate_decision: 'needs_review',
      gate_reason: 'confidence 0.61 is below the threshold 0.85; lowest signal: ocr',
    });

    it('returns a skipped outcome with no summary key', async () => {
      const outcome = await generateForResult(held, {
        adapter: stubAdapter([GOOD]),
        pageText: 'whatever',
      });

      expect(outcome.status).toBe('skipped');
      expect('summary' in outcome).toBe(false);
      expect('document' in outcome).toBe(false);
      // Not an empty summary, not a null one, not a nested one: the key does not
      // exist anywhere in the serialised outcome.
      expect(JSON.stringify(outcome)).not.toContain('summary');
      expect(Object.keys(outcome).sort()).toEqual(['doc_id', 'reason', 'status']);
    });

    it('names the gate as the reason', async () => {
      const outcome = await generateForResult(held, { adapter: stubAdapter([GOOD]), pageText: '' });
      if (outcome.status !== 'skipped') throw new Error('expected a skipped outcome');
      expect(outcome.reason).toContain('the gate held this document');
    });

    it('never calls the model', async () => {
      const adapter = stubAdapter([GOOD]);
      await generateForResult(held, { adapter, pageText: '' });
      expect(adapter.prompts).toHaveLength(0);
    });

    it('skips a document whose deadline never resolved', async () => {
      const outcome = await generateForResult(
        result({ deadline_status: 'unresolved', deadline_end: null }),
        { adapter: stubAdapter([GOOD]), pageText: '' },
      );
      expect(outcome.status).toBe('skipped');
      expect(JSON.stringify(outcome)).not.toContain('summary');
    });

    it('skips a document with no extracted fields', async () => {
      const outcome = await generateForResult(result({ fields: null }), {
        adapter: stubAdapter([GOOD]),
        pageText: '',
      });
      expect(outcome.status).toBe('skipped');
    });
  });

  describe('when the model does not answer the schema', () => {
    it('repairs once and records that it did', async () => {
      const adapter = stubAdapter([{ summary: 'nur eine Zusammenfassung' }, GOOD]);
      const outcome = await generateForResult(result(), { adapter, pageText: '' });

      expect(outcome.status).toBe('generated');
      if (outcome.status !== 'generated') return;
      expect(outcome.document.repaired).toBe(true);
      expect(adapter.prompts).toHaveLength(2);
      expect(adapter.prompts[1]).toContain('Deine vorherige Antwort war nicht gültig');
    });

    it('fails the document after one repair, and writes no summary', async () => {
      const outcome = await generateForResult(result(), {
        adapter: stubAdapter([{ nonsense: true }]),
        pageText: '',
      });

      expect(outcome.status).toBe('failed');
      expect(JSON.stringify(outcome)).not.toContain('"summary"');
      if (outcome.status !== 'failed') return;
      expect(outcome.reason).toContain('after one repair retry');
    });

    it('reports an unreachable model as failed, not as skipped', async () => {
      // The distinction `ProcessOutcome` draws and this one keeps: a held
      // document is a statement about the document, an unreachable server is a
      // statement about the machine, and folding them would misreport both.
      const adapter: LlmAdapter = {
        name: 'down',
        complete: () => Promise.reject(new LlmUnavailable('connection refused')),
      };
      const outcome = await generateForResult(result(), { adapter, pageText: '' });
      expect(outcome.status).toBe('failed');
      if (outcome.status !== 'failed') return;
      expect(outcome.reason).toContain('LlmUnavailable');
    });
  });

  describe('the prompt input', () => {
    it('states the facts the model must not re-derive, and the deadline it must name', () => {
      const input = buildGenerationInput(result(), 'SEITENTEXT HIER');
      expect(input).toContain('Behörde: Finanzamt Köln-Süd - Abteilung Grundsteuer');
      // The deadline reaches the model in German form, which is what the draft
      // is asked to print and what the rubric then looks for.
      expect(input).toContain('Fristende: 28.05.2025');
      expect(input).toContain('SEITENTEXT HIER');
    });

    it('does not hand the model the Aktenzeichen to copy', () => {
      // It is spliced afterwards; putting it in the prompt would invite exactly
      // the transcription error the splice exists to prevent.
      expect(buildGenerationInput(result(), '')).not.toContain(AKTENZEICHEN);
    });

    describe('A2.1 — the remedy is stated, not left to be inferred', () => {
      it('names the remedy the applied rule gives', () => {
        // The fixture's `rule_applied` is the AO branch, whose remedy under
        // § 355 is an Einspruch. Under `generate.v1` the model saw the rule and
        // no remedy, and two of five tax notices answered `Widerspruch`.
        expect(buildGenerationInput(result(), '')).toContain(
          'Statthafter Rechtsbehelf: Einspruch',
        );
      });

      it('names the other remedy on the other branch', () => {
        const municipal = result({
          doctype: 'kommunal_gebuehren',
          rule_applied: BRANCHES.kommunal_gebuehren.rule_applied,
        });
        expect(buildGenerationInput(municipal, '')).toContain(
          'Statthafter Rechtsbehelf: Widerspruch',
        );
      });

      it('leaves the line empty rather than guessing when no remedy follows', () => {
        const unresolved = result({ rule_applied: 'none — the document produced no fields' });
        expect(buildGenerationInput(unresolved, '')).toContain('Statthafter Rechtsbehelf: \n');
      });
    });
  });

  describe('the answer schema', () => {
    it('refuses an empty summary, an empty action list and an empty draft', () => {
      expect(GENERATION_ANSWER.safeParse({ ...GOOD, summary: '' }).success).toBe(false);
      expect(GENERATION_ANSWER.safeParse({ ...GOOD, action_items: [] }).success).toBe(false);
      expect(GENERATION_ANSWER.safeParse({ ...GOOD, draft_body: '' }).success).toBe(false);
    });

    it('refuses an answer longer than the bound', () => {
      expect(
        GENERATION_ANSWER.safeParse({ ...GOOD, draft_body: 'x'.repeat(8001) }).success,
      ).toBe(false);
    });
  });

  describe('the decoding schema', () => {
    it('carries no length bound, at any depth', () => {
      // llama.cpp expands a length bound into that many grammar alternatives.
      // Measured on this host: `maxLength: 1024` compiles, `maxLength: 2048` is
      // refused with "couldn't compile a tool-calling grammar". A client email
      // does not fit in 1024 characters, so the bound cannot live in the
      // grammar — it lives in `GENERATION_ANSWER`, asserted just above.
      const serialised = JSON.stringify(GENERATION_JSON_SCHEMA);
      expect(serialised).not.toContain('maxLength');
      expect(serialised).not.toContain('minLength');
    });

    it('keeps the item bounds, which do compile', () => {
      const properties = (GENERATION_JSON_SCHEMA as { properties: Record<string, unknown> })
        .properties;
      expect(properties.action_items).toMatchObject({ minItems: 1, maxItems: 8 });
    });

    it('still asks for all three parts', () => {
      expect(GENERATION_JSON_SCHEMA).toMatchObject({
        required: ['summary', 'action_items', 'draft_body'],
      });
    });

    it('strips bounds without disturbing anything else', () => {
      expect(
        withoutLengthBounds({
          type: 'object',
          properties: { a: { type: 'string', maxLength: 5, description: 'kept' } },
          examples: [{ minLength: 1 }],
        }),
      ).toEqual({
        type: 'object',
        properties: { a: { type: 'string', description: 'kept' } },
        examples: [{}],
      });
    });
  });
});
