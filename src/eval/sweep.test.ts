import { describe, expect, it } from 'vitest';
import { rulesScoreOnly } from '../confidence/signals.ts';
import { loadThresholds, sweep } from './sweep.ts';
import { readAllResults } from '../extract/results.ts';
import { readLabels } from '../golden/labels.ts';
import type { GoldenLabel } from '../contracts/label.ts';
import type { PipelineResult } from '../contracts/result.ts';

/** F8 spec rule 4 and acceptance criterion 3. */

function label(overrides: Partial<GoldenLabel> = {}): GoldenLabel {
  return {
    doc_id: 'doc',
    sha256: 'a'.repeat(64),
    source_url: 'file:x.pdf',
    doctype: 'grundsteuer_messbetrag',
    split: 'dev',
    fields: {
      issuing_authority: 'Finanzamt München',
      aktenzeichen: '068/297/43699',
      bescheid_date: '2025-04-23',
    },
    expected_deadline: '2025-05-28',
    label_version: 'synthetic-1',
    labelled_at: '2026-01-01T00:00:00.000Z',
    provenance: 'synthetic',
    ...overrides,
  };
}

function result(overrides: Partial<PipelineResult> = {}): PipelineResult {
  const field = (value: string) => ({ value, confidence: 0.98, source_span: { start: 0, end: 1 } });
  return {
    doc_id: 'doc',
    sha256: 'a'.repeat(64),
    split: 'dev',
    tier: 'clean',
    doctype: 'grundsteuer_messbetrag',
    doctype_reason: 'x',
    fields: {
      issuing_authority: field('Finanzamt München'),
      aktenzeichen: field('068/297/43699'),
      bescheid_date: field('2025-04-23'),
    },
    deadline_end: '2025-05-28',
    deadline_status: 'resolved',
    rule_applied: '§ 122 Abs. 2 Nr. 1 AO',
    service_assumption: 'ordinary_post',
    service_date: '2025-04-28',
    steps: [],
    bundesland: 'BY',
    unresolved_reason: null,
    checks: [],
    signals: { ocr: 0.98, schema: 0.98, rules: rulesScoreOnly(1) },
    document_confidence: 0.98,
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
    ...overrides,
  };
}

describe('table shape', () => {
  it('has one row per configured threshold', () => {
    const thresholds = loadThresholds();
    expect(thresholds).toHaveLength(5);
    expect(sweep({ labels: [label()], results: [result()] })).toHaveLength(5);
  });

  it('yields four rows when one threshold is removed', () => {
    // The mechanical form of this is editing config/thresholds.json; the table
    // is generated from the list, never hard-coded.
    const rows = sweep({
      labels: [label()],
      results: [result()],
      thresholds: [0.5, 0.7, 0.85, 0.95],
    });
    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.threshold)).toEqual([0.5, 0.7, 0.85, 0.95]);
  });

  it('walks the thresholds in ascending order', () => {
    const thresholds = loadThresholds();
    expect([...thresholds].sort((a, b) => a - b)).toEqual(thresholds);
  });
});

describe('coverage and precision', () => {
  it('counts coverage over the split, not over the results that happen to exist', () => {
    const rows = sweep({
      labels: [label({ doc_id: 'a' }), label({ doc_id: 'b' })],
      results: [result({ doc_id: 'a' })],
      thresholds: [0.5],
    });
    expect(rows[0]!.documents).toBe(2);
    expect(rows[0]!.autoCount).toBe(1);
    expect(rows[0]!.coverage).toBeCloseTo(0.5);
  });

  it('drops a document out of the auto set as the threshold rises past it', () => {
    const rows = sweep({
      labels: [label()],
      results: [result({ document_confidence: 0.9 })],
      thresholds: [0.85, 0.95],
    });
    expect(rows[0]!.autoCount).toBe(1);
    expect(rows[1]!.autoCount).toBe(0);
  });

  it('never counts an unresolved deadline as automated, at any threshold', () => {
    const rows = sweep({
      labels: [label()],
      results: [result({ deadline_status: 'unresolved', deadline_end: null, document_confidence: 1 })],
      thresholds: [0.01, 0.5, 0.99],
    });
    for (const row of rows) expect(row.autoCount).toBe(0);
  });

  it('micro-averages precision over the three extracted fields', () => {
    const rows = sweep({
      labels: [label()],
      results: [
        result({
          fields: {
            issuing_authority: { value: 'Finanzamt München', confidence: 1, source_span: null },
            aktenzeichen: { value: 'WRONG', confidence: 1, source_span: null },
            bescheid_date: { value: '2025-04-23', confidence: 1, source_span: null },
          },
        }),
      ],
      thresholds: [0.5],
    });
    expect(rows[0]!.precision).toBeCloseTo(2 / 3);
  });
});

// F8.S2.T2 — the fixture the whole column exists for.
describe('a document whose extraction is perfect and whose deadline is wrong', () => {
  const rows = sweep({
    labels: [label()],
    results: [result({ deadline_end: '2025-05-27' })], // one day early
    thresholds: [0.5],
  });

  it('counts in the wrong-deadline column', () => {
    expect(rows[0]!.wrongDeadlines).toBe(1);
  });

  it('does not count in the precision column', () => {
    // All three extracted fields are right, so precision is untouched. That
    // separation is the point: an extraction error costs a correction, a missed
    // Frist costs the case, and folding them together hides the second inside
    // the first.
    expect(rows[0]!.precision).toBe(1);
  });

  it('passed the gate, which is what makes it dangerous', () => {
    expect(rows[0]!.autoCount).toBe(1);
    expect(rows[0]!.coverage).toBe(1);
  });

  it('is counted against expected_deadline, not against extraction success', () => {
    // Same result, but now the label agrees — nothing else changed.
    const agreeing = sweep({
      labels: [label({ expected_deadline: '2025-05-27' })],
      results: [result({ deadline_end: '2025-05-27' })],
      thresholds: [0.5],
    });
    expect(agreeing[0]!.wrongDeadlines).toBe(0);
    expect(agreeing[0]!.precision).toBe(1);
  });

  it('counts a missing deadline as wrong when the label expects one', () => {
    const missing = sweep({
      labels: [label()],
      results: [result({ deadline_end: null })],
      thresholds: [0.5],
    });
    expect(missing[0]!.wrongDeadlines).toBe(1);
  });
});

// AMT-44 — a label that has not been given a deadline yet must not read as a
// wrong one, even when the pipeline derived a value that disagrees with
// nothing (there is nothing to disagree with).
describe('a document labelled deadline_unlabelled', () => {
  const rows = sweep({
    labels: [label({ expected_deadline: null, deadline_unlabelled: true })],
    results: [result({ deadline_end: '2025-06-01' })],
    thresholds: [0.5],
  });

  it('does not count in the wrong-deadline column', () => {
    expect(rows[0]!.wrongDeadlines).toBe(0);
  });

  it('counts in the deadline-unlabelled column instead', () => {
    expect(rows[0]!.deadlineUnlabelled).toBe(1);
  });

  it('leaves coverage and precision untouched — the gate decision and the three fields are still real', () => {
    expect(rows[0]!.coverage).toBe(1);
    expect(rows[0]!.precision).toBe(1);
  });
});

describe('against the real corpus', () => {
  const rows = sweep({ labels: readLabels(), results: readAllResults(), split: 'dev' });

  it('produces a row per threshold with sane values', () => {
    expect(rows).toHaveLength(5);
    for (const row of rows) {
      expect(row.coverage).toBeGreaterThanOrEqual(0);
      expect(row.coverage).toBeLessThanOrEqual(1);
      // Precision is `null` exactly when the gate admitted nothing — undefined
      // rather than zero. Anywhere else it must be a real ratio, and the two
      // cases are asserted separately so a stray null cannot slip through as
      // "sane".
      if (row.autoCount === 0) {
        expect(row.precision).toBeNull();
      } else {
        expect(row.precision).toBeGreaterThanOrEqual(0);
        expect(row.precision).toBeLessThanOrEqual(1);
      }
      expect(row.wrongDeadlines).toBeGreaterThanOrEqual(0);
    }
  });

  it('never lets coverage rise as the threshold rises', () => {
    for (let i = 1; i < rows.length; i++) {
      expect(rows[i]!.coverage).toBeLessThanOrEqual(rows[i - 1]!.coverage);
    }
  });

  it('reports the wrong-deadline count for this run', () => {
    process.stdout.write(
      `\n[sweep] dev split — ${rows
        .map(
          (r) =>
            `${r.threshold.toFixed(2)}: cov ${r.coverage.toFixed(3)}, prec ${r.precision === null ? 'n/a' : r.precision.toFixed(3)}, wrong deadlines ${r.wrongDeadlines}`,
        )
        .join(' | ')}\n`,
    );
    // Asserted only as "a number", never as "zero": the honest value is
    // whatever it is, and tuning to keep it at zero is the failure mode.
    expect(Number.isInteger(rows[0]!.wrongDeadlines)).toBe(true);
  });
});
