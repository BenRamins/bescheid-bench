import { existsSync, rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { REPAIR_PREFIX, UNSUPPORTED_VALUE_PENALTY, extractFields, findSpan } from './extract.ts';
import { processDocument } from './pipeline.ts';
import { resultPath } from './results.ts';
import { analyzeDocument } from '../ocr/analyze.ts';
import { shutdownOcr } from '../ocr/local.ts';
import { FixtureAdapter } from '../llm/fixture.ts';
import { SchemaViolation, type JsonSchema, type LlmAdapter, type LlmCompletion } from '../llm/types.ts';
import { resolveConfig } from '../meta/config.ts';
import { clearPromptCache, loadPrompt } from './prompt.ts';

const config = resolveConfig();

afterAll(async () => {
  await shutdownOcr();
});

/** An adapter that returns a scripted sequence of answers. */
function scripted(answers: unknown[]): LlmAdapter & { prompts: string[] } {
  const prompts: string[] = [];
  let call = 0;
  return {
    name: 'scripted',
    prompts,
    complete: async (prompt: string, _schema: JsonSchema): Promise<LlmCompletion> => {
      prompts.push(prompt);
      return {
        value: answers[Math.min(call++, answers.length - 1)],
        mode: 'scripted',
        model: 'scripted',
        repaired: false,
      };
    },
  };
}

describe('the prompt', () => {
  it('loads extract.v2 and hides the reader-facing header from the model', () => {
    clearPromptCache();
    const template = loadPrompt('extract.v2');
    expect(template).toContain('issuing_authority');
    expect(template).toContain('{{DOCUMENT}}');
    expect(template).not.toContain('Never edited in place');
  });

  it('states the same three conventions the matcher enforces', () => {
    const template = loadPrompt('extract.v2');
    expect(template).toContain('Abteilungs');
    expect(template).toContain('buchstabengetreu');
    expect(template).toContain('Fällig am');
  });
});

describe('source spans', () => {
  it('locates a value that is literally on the page', () => {
    expect(findSpan('Finanzamt München\nAktenzeichen: 068/297/43699', '068/297/43699')).toEqual({
      start: 32,
      end: 45,
    });
  });

  it('locates a value whose whitespace differs from the page', () => {
    const span = findSpan('Finanzamt Köln-Süd\nAbteilung Grundsteuer', 'Finanzamt Köln-Süd Abteilung Grundsteuer');
    expect(span).not.toBeNull();
    expect(span!.start).toBe(0);
  });

  it('returns null for a value the page does not support', () => {
    expect(findSpan('Finanzamt München', 'Stadt Leipzig')).toBeNull();
    expect(findSpan('anything', '')).toBeNull();
  });
});

describe('extraction against a real document', () => {
  it('returns exactly the three fields, each with value, confidence and span', async () => {
    const { result: ocr } = await analyzeDocument('syn-1-000', { config });
    const extraction = await extractFields(
      ocr,
      scripted([
        {
          issuing_authority: 'Finanzamt München',
          aktenzeichen: '068/297/43699',
          bescheid_date: '22.04.2025',
        },
      ]),
    );

    expect(Object.keys(extraction.fields).sort()).toEqual([
      'aktenzeichen',
      'bescheid_date',
      'issuing_authority',
    ]);
    for (const field of Object.values(extraction.fields)) {
      expect(field).toHaveProperty('value');
      expect(field).toHaveProperty('confidence');
      expect(field).toHaveProperty('source_span');
    }
  });

  it('normalises the date to ISO while keeping the span of what the page printed', async () => {
    const { result: ocr } = await analyzeDocument('syn-1-000', { config });
    const extraction = await extractFields(
      ocr,
      scripted([
        {
          issuing_authority: 'Finanzamt München',
          aktenzeichen: '068/297/43699',
          bescheid_date: '22.04.2025',
        },
      ]),
    );

    const date = extraction.fields.bescheid_date;
    expect(date.value).toBe('2025-04-22');
    expect(date.source_span).not.toBeNull();
    // The page prints the German form, so the reading is fully supported and
    // must not be penalised for the format it was normalised into.
    expect(date.confidence).toBeGreaterThan(UNSUPPORTED_VALUE_PENALTY);
  });

  it('keeps an empty value as a zero-confidence reading rather than refusing the document', async () => {
    const { result: ocr } = await analyzeDocument('syn-1-000', { config });
    const extraction = await extractFields(
      ocr,
      scripted([{ issuing_authority: '', aktenzeichen: '068/297/43699', bescheid_date: '22.04.2025' }]),
    );

    expect(extraction.fields.issuing_authority.value).toBe('');
    expect(extraction.fields.issuing_authority.confidence).toBe(0);
    expect(extraction.fields.issuing_authority.source_span).toBeNull();
    // The other two readings are unaffected — one unread field is not a lost document.
    expect(extraction.fields.aktenzeichen.confidence).toBeGreaterThan(0);
  });

  it('discounts a value the page does not support', async () => {
    const { result: ocr } = await analyzeDocument('syn-1-000', { config });
    const extraction = await extractFields(
      ocr,
      scripted([
        {
          issuing_authority: 'Stadt Leipzig',
          aktenzeichen: '068/297/43699',
          bescheid_date: '22.04.2025',
        },
      ]),
    );

    expect(extraction.fields.issuing_authority.source_span).toBeNull();
    expect(extraction.fields.issuing_authority.confidence).toBeLessThan(
      extraction.fields.aktenzeichen.confidence,
    );
  });
});

// F5 acceptance criteria 2 and 3.
describe('rejection at the boundary', () => {
  it('retries once with a repair instruction naming the problem', async () => {
    const { result: ocr } = await analyzeDocument('syn-1-000', { config });
    const adapter = scripted([
      // A missing key, not an empty value: this is malformed output.
      { issuing_authority: 'Finanzamt München', aktenzeichen: '068/297/43699' },
      {
        issuing_authority: 'Finanzamt München',
        aktenzeichen: '068/297/43699',
        bescheid_date: '22.04.2025',
      },
    ]);

    const extraction = await extractFields(ocr, adapter);

    expect(adapter.prompts).toHaveLength(2);
    expect(adapter.prompts[1]).toContain(REPAIR_PREFIX);
    expect(adapter.prompts[1]).toContain('bescheid_date');
    expect(extraction.repaired).toBe(true);
    expect(extraction.fields.bescheid_date.value).toBe('2025-04-22');
  });

  it('raises SchemaViolation for a missing field and writes no result file', async () => {
    const missing = { issuing_authority: 'Finanzamt München', aktenzeichen: '068/297/43699' };
    const { result: ocr } = await analyzeDocument('syn-1-002', { config });

    await expect(extractFields(ocr, scripted([missing, missing]))).rejects.toThrow(SchemaViolation);

    const path = resultPath(config, 'schema-violation-probe');
    rmSync(path, { force: true });
    const outcome = await processDocument('syn-1-002', {
      config,
      adapter: scripted([missing, missing]),
    });
    expect(outcome.result).toBeNull();
    expect(outcome.violation).toBeInstanceOf(SchemaViolation);
    expect(outcome.skippedReason).toBe('schema_violation');
  });

  it('rejects a bescheid_date of "irgendwann" rather than coercing it', async () => {
    const { result: ocr } = await analyzeDocument('syn-1-002', { config });
    const answer = {
      issuing_authority: 'Finanzamt Dresden-Nord',
      aktenzeichen: '068/297/43699',
      bescheid_date: 'irgendwann',
    };

    await expect(extractFields(ocr, scripted([answer, answer]))).rejects.toThrow(SchemaViolation);
    await expect(extractFields(ocr, scripted([answer, answer]))).rejects.toThrow(/irgendwann/);
  });

  it('gives up after exactly one repair retry', async () => {
    const { result: ocr } = await analyzeDocument('syn-1-002', { config });
    const adapter = scripted([{}, {}, {}]);
    await expect(extractFields(ocr, adapter)).rejects.toThrow(SchemaViolation);
    expect(adapter.prompts).toHaveLength(2);
  });
});

describe('the pipeline', () => {
  /**
   * The adapter is injected, and that is the fix rather than a detail.
   *
   * This test used to call `processDocument` with no adapter, so it resolved the
   * **live** backend and put a 35B model on the critical path of a unit test.
   * It failed roughly one full-suite run in three: a model call that times out,
   * overflows the 4096-token slot, or is merely slow under the load of the rest
   * of the serial project returns `LlmUnavailable`, which by design writes no
   * result file — and the assertion below then read `expected null not to be
   * null` with no hint that the cause was infrastructure rather than the
   * pipeline.
   *
   * What this test is *about* is that a document which extracts successfully
   * gets a result file with honest provenance. `FixtureAdapter` gives that
   * deterministically. Whether a live model answers is measured by `pnpm
   * pipeline` and reported in the run log — it is not a property a unit test
   * should be silently gated on.
   */
  it('writes a result file for a document it could extract', async () => {
    const outcome = await processDocument('syn-1-000', {
      config,
      adapter: new FixtureAdapter(),
    });
    expect(outcome.result).not.toBeNull();
    expect(existsSync(resultPath(config, 'syn-1-000'))).toBe(true);
    expect(outcome.result!.provenance.prompt_version).toBe('extract.v2');
    expect(outcome.result!.provenance.llm_mode).not.toBe('not consulted');
  });

  it('records a document OCR could not open, with no fields', async () => {
    const outcome = await processDocument('adversarial-1-encrypted', { config });
    expect(outcome.result!.doctype).toBe('unknown');
    expect(outcome.result!.fields).toBeNull();
    expect(outcome.result!.doctype_reason).toContain('password_protected');
    expect(outcome.skippedReason).toBe('password_protected');
  });

  it('short-circuits before extraction when the DocType is unknown', async () => {
    let calls = 0;
    const counting: LlmAdapter = {
      name: 'counting',
      complete: async () => {
        calls += 1;
        return { value: { doctype: 'unknown', reason: 'x' }, mode: 'stub', model: 'stub', repaired: false };
      },
    };

    const outcome = await processDocument('adversarial-1-longform', {
      config,
      adapter: counting,
      dryRun: true,
    });

    expect(outcome.result!.fields).toBeNull();
    // OCR already refused the file, so not even the classifier was consulted.
    expect(calls).toBe(0);
  });
});
