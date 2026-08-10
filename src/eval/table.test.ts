import { describe, expect, it } from 'vitest';
import {
  isCorpusAbsent,
  renderAbsentNote,
  renderMetricsTable,
  renderUnlabelledNote,
} from './table.ts';
import type { EvalReport, FieldMetrics } from './metrics.ts';

/**
 * AMT-44 — the note that names how many documents were excluded from the
 * `deadline_end` row because the label says `deadline_unlabelled` rather than
 * giving a value. Silent exclusion would be worse than the false-positive it
 * replaces, so the note must appear whenever the count is non-zero and never
 * be absent-by-default; F8.S2.T3 pins `pnpm eval --sweep | grep -c '^|'` at
 * exactly 7, so no line this prints may begin with `|`.
 */

function fieldRow(overrides: Partial<FieldMetrics> = {}): FieldMetrics {
  return {
    field: 'deadline_end',
    rule: 'exact ISO — derived by rule, not extracted',
    precision: 1,
    recall: 1,
    n: 10,
    tp: 10,
    fp: 0,
    fn: 0,
    missing: 0,
    unlabelled: 0,
    ...overrides,
  };
}

function report(unlabelled: number): EvalReport {
  return {
    split: 'dev',
    rows: [fieldRow({ unlabelled })],
    excluded: [],
    noGroundTruth: [],
    counts: { documents: 10, results: 10, auto: 10, needs_review: 0, unprocessed: 0 },
  };
}

/**
 * Run 3 — a corpus that is not on disk must not print as a corpus that failed.
 *
 * The bug this pins: `pnpm smoke` resets `$DATA_DIR`, `pnpm demo` rebuilds only
 * the synthetic corpus, and the next `pnpm eval --all` reported OParl
 * `issuing_authority 0.000 / 0.000`. Arithmetically correct — the denominator is
 * the labels, so every unprocessed document is a false negative — and completely
 * misleading, because it reads as total extraction failure when the PDFs were
 * simply absent.
 */
function absentReport(documents: number, results: number): EvalReport {
  return {
    split: 'dev',
    rows: [
      fieldRow({ field: 'issuing_authority', precision: 0, recall: 0, n: 13, tp: 0, fp: 0, fn: 13 }),
    ],
    excluded: [],
    noGroundTruth: [],
    counts: {
      documents,
      results,
      auto: 0,
      needs_review: 0,
      unprocessed: documents - results,
    },
  };
}

describe('a corpus with no fetched documents', () => {
  it('is recognised as absent rather than as failing', () => {
    expect(isCorpusAbsent(absentReport(13, 0))).toBe(true);
  });

  it('prints a named absence, not a zero', () => {
    const report = absentReport(13, 0);
    const table = renderMetricsTable(report).join('\n');

    expect(table, 'an absent corpus still printed a zero').not.toContain('0.000');
    expect(table).toContain('—');
    // The label count is still real and still printed: 13 documents are
    // waiting, which is the fact that makes the absence actionable.
    expect(table).toContain('13');

    const note = renderAbsentNote(report, 'oparl').join('\n');
    expect(note).toMatch(/corpus absent/i);
    expect(note).toMatch(/not be read as extraction failure/i);
    expect(note).toContain('pnpm fetch:oparl');
    for (const line of renderAbsentNote(report, 'oparl')) {
      // F8.S2.T3 pins the sweep's table-row count.
      expect(line.startsWith('|')).toBe(false);
    }
  });

  it('still prints real zeros for a corpus that was processed and failed', () => {
    // The distinction the whole change rests on. 13 documents processed, none
    // correct, is a measurement and must survive as 0.000.
    const processed = absentReport(13, 13);
    expect(isCorpusAbsent(processed)).toBe(false);
    expect(renderMetricsTable(processed).join('\n')).toContain('0.000');
    expect(renderAbsentNote(processed, 'oparl')).toEqual([]);
  });

  it('says nothing about a partially processed split', () => {
    // Those zeros are real too, and the existing `N unprocessed` count already
    // qualifies them. Only all-or-nothing absence gets the named note.
    const partial = absentReport(13, 4);
    expect(isCorpusAbsent(partial)).toBe(false);
    expect(renderAbsentNote(partial, 'oparl')).toEqual([]);
  });

  it('is silent on an empty split rather than calling it absent', () => {
    expect(isCorpusAbsent(absentReport(0, 0))).toBe(false);
  });
});

describe('renderUnlabelledNote', () => {
  it('is absent when nothing is unlabelled', () => {
    expect(renderUnlabelledNote(report(0))).toEqual([]);
  });

  it('is present, and never starts with a table pipe, when the count is above zero', () => {
    const lines = renderUnlabelledNote(report(3));
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) expect(line.startsWith('|')).toBe(false);
    expect(lines.join(' ')).toContain('3');
    expect(lines.join(' ')).toContain('deadline_unlabelled');
  });

  it('uses singular phrasing for exactly one', () => {
    const lines = renderUnlabelledNote(report(1));
    expect(lines.join(' ')).toMatch(/\b1 document\b/);
    expect(lines.join(' ')).not.toContain('documents');
  });
});
