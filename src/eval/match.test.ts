import { describe, expect, it } from 'vitest';
import { rulesScoreOnly } from '../confidence/signals.ts';
import { COMPARATORS, EVAL_FIELDS, comparatorFor } from './match.ts';
import { scoreField } from './metrics.ts';
import type { GoldenLabel } from '../contracts/label.ts';
import type { PipelineResult } from '../contracts/result.ts';

/** F8 spec rule 2 and F8.S1.T1 — one comparator per field, kept separate. */

function label(overrides: Partial<GoldenLabel> = {}): GoldenLabel {
  return {
    doc_id: 'syn-1-000',
    sha256: 'a'.repeat(64),
    source_url: 'file:data/source/syn-1-000.pdf',
    doctype: 'grundsteuer_messbetrag',
    split: 'dev',
    fields: {
      issuing_authority: 'Finanzamt Köln-Süd - Abteilung Grundsteuer',
      aktenzeichen: '143 271 50815',
      bescheid_date: '2025-03-10',
    },
    expected_deadline: '2025-04-14',
    label_version: 'synthetic-1',
    labelled_at: '2026-01-01T00:00:00.000Z',
    provenance: 'synthetic',
    ...overrides,
  };
}

function result(values: {
  authority?: string;
  aktenzeichen?: string;
  date?: string;
  deadline?: string | null;
}): PipelineResult {
  const field = (value: string) => ({ value, confidence: 0.9, source_span: null });
  return {
    doc_id: 'syn-1-000',
    sha256: 'a'.repeat(64),
    split: 'dev',
    tier: 'clean',
    doctype: 'grundsteuer_messbetrag',
    doctype_reason: 'x',
    fields: {
      issuing_authority: field(values.authority ?? 'Finanzamt Köln-Süd - Abteilung Grundsteuer'),
      aktenzeichen: field(values.aktenzeichen ?? '143 271 50815'),
      bescheid_date: field(values.date ?? '2025-03-10'),
    },
    deadline_end: values.deadline === undefined ? '2025-04-14' : values.deadline,
    deadline_status: 'resolved',
    rule_applied: 'x',
    service_assumption: 'ordinary_post',
    service_date: '2025-03-13',
    steps: [],
    bundesland: 'NW',
    unresolved_reason: null,
    checks: [],
    signals: { ocr: 1, schema: 1, rules: rulesScoreOnly(1) },
    document_confidence: 1,
    gate_decision: 'auto',
    gate_reason: 'fine',
    gate_threshold: 0.85,
    provenance: {
      ocr_adapter: 'local',
      ocr_source: 'text_layer',
      ocr_confidence: 0.98,
      llm_adapter: 'fixture',
      llm_mode: 'fixture:derived',
      model: 'none',
      endpoint: null,
      prompt_version: 'extract.v2',
      repaired: false,
    },
    extracted_at: '2026-07-29T00:00:00.000Z',
  };
}

describe('the four comparators', () => {
  it('covers exactly the three fields plus the derived deadline', () => {
    expect([...EVAL_FIELDS]).toEqual([
      'issuing_authority',
      'aktenzeichen',
      'bescheid_date',
      'deadline_end',
    ]);
  });

  it('normalises whitespace and case for the authority', () => {
    const compare = comparatorFor('issuing_authority');
    expect(
      compare.matches(
        'Finanzamt Köln-Süd - Abteilung Grundsteuer',
        '  finanzamt   köln-süd - abteilung  grundsteuer ',
      ),
    ).toBe(true);
    expect(compare.matches('Finanzamt Köln-Süd - Abteilung Grundsteuer', 'Finanzamt Köln-Süd')).toBe(
      false,
    );
  });

  it('compares the Aktenzeichen exactly, spaces and all', () => {
    const compare = comparatorFor('aktenzeichen');
    expect(compare.matches('143 271 50815', '143 271 50815')).toBe(true);
    expect(compare.matches('143 271 50815', '143/271/50815')).toBe(false);
    expect(compare.matches('143 271 50815', ' 143 271 50815')).toBe(false);
  });

  it('compares both dates as exact ISO', () => {
    expect(comparatorFor('bescheid_date').matches('2025-03-10', '2025-03-10')).toBe(true);
    expect(comparatorFor('bescheid_date').matches('2025-03-10', '10.03.2025')).toBe(false);
    expect(comparatorFor('deadline_end').matches('2025-04-14', '2025-04-14')).toBe(true);
    expect(comparatorFor('deadline_end').matches('2025-04-14', '2025-04-13')).toBe(false);
  });

  it('does not use one comparator for every field', () => {
    // The authority comparator would accept a spaced-vs-slashed Aktenzeichen;
    // the Aktenzeichen comparator must not, and they must not be the same
    // function.
    expect(COMPARATORS.issuing_authority.matches).not.toBe(COMPARATORS.aktenzeichen.matches);
    expect(COMPARATORS.issuing_authority.matches('143 271 50815', '143  271  50815')).toBe(true);
    expect(COMPARATORS.aktenzeichen.matches('143 271 50815', '143  271  50815')).toBe(false);
  });

  it('reads the deadline off the result rather than out of the fields', () => {
    expect(COMPARATORS.deadline_end.actual(result({ deadline: '2025-04-14' }))).toBe('2025-04-14');
    expect(COMPARATORS.deadline_end.actual(result({ deadline: null }))).toBeNull();
  });
});

describe('counting', () => {
  const byId = (r: PipelineResult | undefined) =>
    new Map(r === undefined ? [] : [[r.doc_id, r] as const]);

  it('counts a correct prediction as a true positive', () => {
    const score = scoreField('aktenzeichen', [label()], byId(result({})));
    expect(score).toMatchObject({ tp: 1, fp: 0, fn: 0, n: 1 });
    expect(score.precision).toBe(1);
    expect(score.recall).toBe(1);
  });

  it('counts a wrong prediction as both a false positive and a false negative', () => {
    const score = scoreField('aktenzeichen', [label()], byId(result({ aktenzeichen: '999 999 99999' })));
    expect(score).toMatchObject({ tp: 0, fp: 1, fn: 1, n: 1 });
    expect(score.precision).toBe(0);
    expect(score.recall).toBe(0);
  });

  it('counts a document with no result at all against recall', () => {
    const score = scoreField('aktenzeichen', [label()], byId(undefined));
    expect(score).toMatchObject({ tp: 0, fp: 0, fn: 1, missing: 1, n: 1 });
    expect(score.recall).toBe(0);
    // Precision is undefined with no predictions; reported as 0 rather than NaN.
    expect(score.precision).toBe(0);
  });

  it('counts an empty prediction as missing, not as a wrong answer', () => {
    const score = scoreField('issuing_authority', [label()], byId(result({ authority: '' })));
    expect(score).toMatchObject({ tp: 0, fp: 0, fn: 1, missing: 1 });
  });

  it('counts a value predicted where the label has none as a false positive', () => {
    const adversarial = label({
      doc_id: 'adversarial-1-empty',
      doctype: 'unknown',
      fields: null,
      expected_deadline: null,
    });
    const invented = { ...result({}), doc_id: 'adversarial-1-empty' };
    const score = scoreField('aktenzeichen', [adversarial], byId(invented));
    expect(score).toMatchObject({ tp: 0, fp: 1, n: 0 });
  });

  it('leaves an unlabelled document out of n entirely', () => {
    const adversarial = label({ doctype: 'unknown', fields: null, expected_deadline: null });
    expect(scoreField('aktenzeichen', [adversarial], byId(undefined)).n).toBe(0);
  });
});

// AMT-44 — a label may say the deadline is not yet labelled, distinct from
// "nothing to label" (doctype: unknown). Both leave expected_deadline null,
// but only the adversarial case should count a derived value as a false
// positive.
describe('the deadline_unlabelled marker', () => {
  const byId = (r: PipelineResult | undefined) =>
    new Map(r === undefined ? [] : [[r.doc_id, r] as const]);

  it('excludes the document from n and does not count a derived deadline as a false positive', () => {
    const unlabelled = label({ expected_deadline: null, deadline_unlabelled: true });
    const score = scoreField('deadline_end', [unlabelled], byId(result({ deadline: '2025-04-14' })));
    expect(score).toMatchObject({ n: 0, tp: 0, fp: 0, fn: 0, unlabelled: 1 });
  });

  it('is not excluded when nothing was derived either — still just unlabelled, not missing', () => {
    const unlabelled = label({ expected_deadline: null, deadline_unlabelled: true });
    const score = scoreField('deadline_end', [unlabelled], byId(result({ deadline: null })));
    expect(score).toMatchObject({ n: 0, missing: 0, unlabelled: 1 });
  });

  it('contrast: an adversarial (doctype unknown, no marker) empty label still counts a false positive', () => {
    const adversarial = label({
      doc_id: 'adversarial-1-empty',
      doctype: 'unknown',
      fields: null,
      expected_deadline: null,
    });
    const invented = { ...result({ deadline: '2025-04-14' }), doc_id: 'adversarial-1-empty' };
    const score = scoreField('deadline_end', [adversarial], byId(invented));
    expect(score).toMatchObject({ tp: 0, fp: 1, n: 0, unlabelled: 0 });
  });
});
