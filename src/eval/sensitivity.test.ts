import { describe, expect, it } from 'vitest';
import { readAllResults } from '../extract/results.ts';
import { readLabels } from '../golden/labels.ts';
import { evaluateSplit } from './metrics.ts';
import { renderMetricsTable } from './table.ts';
import type { GoldenLabel } from '../contracts/label.ts';

/**
 * F8 acceptance criterion 2 and F8.S1.T3: **editing one label value changes at
 * least one printed number**.
 *
 * This is the test that proves the table is computed rather than decorative. A
 * metrics view that does not move when the ground truth moves is a metrics view
 * that is not reading the ground truth, and every number it prints is a lie that
 * happens to look plausible.
 *
 * The mutation is applied to an in-memory copy — `golden/labels.jsonl` is never
 * touched.
 */

const LABELS = readLabels();
const RESULTS = readAllResults();

function mutate(labels: readonly GoldenLabel[], docId: string, change: Partial<GoldenLabel['fields'] & object>): GoldenLabel[] {
  return labels.map((label) =>
    label.doc_id === docId && label.fields !== null
      ? { ...label, fields: { ...label.fields, ...change } }
      : label,
  );
}

/** A dev-split document the pipeline actually read, so the change can register. */
function correctlyReadDevDoc(): string {
  const byId = new Map(RESULTS.map((r) => [r.doc_id, r]));
  const hit = LABELS.find((label) => {
    if (label.split !== 'dev' || label.fields === null) return false;
    const result = byId.get(label.doc_id);
    return result?.fields != null && result.fields.aktenzeichen.value === label.fields.aktenzeichen;
  });
  if (hit === undefined) throw new Error('no correctly-read dev document to mutate');
  return hit.doc_id;
}

describe('label sensitivity', () => {
  const baseline = evaluateSplit(LABELS, RESULTS, 'dev');

  it('has something to measure', () => {
    expect(LABELS.length).toBeGreaterThan(0);
    expect(RESULTS.length).toBeGreaterThan(0);
    expect(baseline.counts.documents).toBeGreaterThan(0);
  });

  it('moves a printed number when one Aktenzeichen label is edited', () => {
    const docId = correctlyReadDevDoc();
    const mutated = evaluateSplit(
      mutate(LABELS, docId, { aktenzeichen: 'DEFINITELY NOT THE VALUE' }),
      RESULTS,
      'dev',
    );

    const before = baseline.rows.find((r) => r.field === 'aktenzeichen')!;
    const after = mutated.rows.find((r) => r.field === 'aktenzeichen')!;

    expect(after.tp).toBe(before.tp - 1);
    expect(after.precision).toBeLessThan(before.precision);
    expect(after.recall).toBeLessThan(before.recall);
  });

  it('moves the rendered table, not only the numbers behind it', () => {
    const docId = correctlyReadDevDoc();
    const mutated = evaluateSplit(
      mutate(LABELS, docId, { aktenzeichen: 'DEFINITELY NOT THE VALUE' }),
      RESULTS,
      'dev',
    );
    expect(renderMetricsTable(mutated)).not.toEqual(renderMetricsTable(baseline));
  });

  it('moves the deadline column when an expected_deadline is edited', () => {
    const byId = new Map(RESULTS.map((r) => [r.doc_id, r]));
    const target = LABELS.find(
      (label) =>
        label.split === 'dev' &&
        label.expected_deadline !== null &&
        byId.get(label.doc_id)?.deadline_end === label.expected_deadline,
    );
    expect(target).toBeDefined();

    const mutated = evaluateSplit(
      LABELS.map((label) =>
        label.doc_id === target!.doc_id ? { ...label, expected_deadline: '1999-01-01' } : label,
      ),
      RESULTS,
      'dev',
    );

    const before = baseline.rows.find((r) => r.field === 'deadline_end')!;
    const after = mutated.rows.find((r) => r.field === 'deadline_end')!;
    expect(after.tp).toBe(before.tp - 1);
    expect(after.precision).toBeLessThan(before.precision);
  });

  it('leaves the other fields alone when only one is edited', () => {
    const docId = correctlyReadDevDoc();
    const mutated = evaluateSplit(
      mutate(LABELS, docId, { aktenzeichen: 'DEFINITELY NOT THE VALUE' }),
      RESULTS,
      'dev',
    );

    for (const field of ['issuing_authority', 'bescheid_date', 'deadline_end'] as const) {
      expect(mutated.rows.find((r) => r.field === field)).toEqual(
        baseline.rows.find((r) => r.field === field),
      );
    }
  });

  it('does not touch golden/labels.jsonl', () => {
    // The mutation above is on an in-memory copy; re-reading must be unchanged.
    expect(readLabels()).toEqual(LABELS);
  });
});
