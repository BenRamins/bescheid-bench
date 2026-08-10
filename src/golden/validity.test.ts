import { describe, expect, it } from 'vitest';
import { EVAL_FIELDS } from '../eval/match.ts';
import { evaluateSplit } from '../eval/metrics.ts';
import { CORPORA } from '../meta/config.ts';
import type { GoldenLabel } from '../contracts/label.ts';
import {
  GROUND_TRUTH_VALIDITY,
  VALIDITY_CORPORA,
  comparableFields,
  excludedFields,
  renderValidityNotes,
  renderValidityReport,
  validityFor,
} from './validity.ts';

/**
 * V1 — ground-truth validity is declared, justified, and enforced.
 *
 * The defect: `pnpm eval` printed `0.000/0.000` for two OParl fields whose
 * ground truth denotes a different quantity from the one the pipeline extracts.
 * Read plainly, that says extraction failed. Extraction was never tested.
 *
 * These tests pin the three properties that keep it fixed:
 *
 * 1. **Every field of every corpus is accounted for**, as comparable, as a
 *    different concept, or as having no ground truth at all — no field can fall
 *    through unflagged.
 * 2. **Every flag carries prose.** A validity claim nobody justified is a claim
 *    nobody can check, which is the same failure one level up.
 * 3. **An invalid comparison is neither scored nor silent.** It leaves the
 *    table *and* appears by name with its reason.
 */

/**
 * Long enough that a placeholder cannot pass.
 *
 * Not an arbitrary style rule: the whole value of this module is the sentence
 * next to the flag, and `justification: 'n/a'` would satisfy a non-empty check
 * while restoring the exact state V1 exists to end.
 */
const MIN_JUSTIFICATION = 40;

describe('the validity declarations', () => {
  it('declares exactly one entry per corpus, with no duplicates', () => {
    const declared = GROUND_TRUTH_VALIDITY.map((entry) => entry.corpus);
    expect([...declared].sort()).toEqual([...VALIDITY_CORPORA].sort());
    expect(new Set(declared).size).toBe(declared.length);
  });

  it('covers every corpus that has labels on disk', () => {
    // The compile-time `satisfies` in validity.ts says the same thing; this says
    // it at runtime too, because a `CORPORA` entry added with a cast would slip
    // past the type check and be scored on every field by default.
    for (const corpus of CORPORA) {
      expect(() => validityFor(corpus), `no validity declared for ${corpus}`).not.toThrow();
    }
  });

  it('refuses a corpus it has no declaration for, rather than defaulting', () => {
    // @ts-expect-error — the point of the test is the runtime behaviour of the
    // case the type forbids: a silent default here would score an unflagged
    // corpus on all four fields.
    expect(() => validityFor('nonexistent-corpus')).toThrow(/no ground-truth validity/i);
  });

  it('accounts for every eval field exactly once, in every corpus', () => {
    for (const validity of GROUND_TRUTH_VALIDITY) {
      const scored = validity.fields.map((entry) => entry.field);
      const absent = validity.noGroundTruth.map((entry) => entry.field);
      const all = [...scored, ...absent];

      expect([...all].sort(), `${validity.corpus} does not cover every field`).toEqual(
        [...EVAL_FIELDS].sort(),
      );
      expect(new Set(all).size, `${validity.corpus} lists a field twice`).toBe(all.length);
    }
  });

  it('leaves no field without a justification string — V1.T1', () => {
    for (const validity of GROUND_TRUTH_VALIDITY) {
      expect(validity.source.trim().length).toBeGreaterThan(0);

      for (const entry of validity.fields) {
        const where = `${validity.corpus}.${entry.field}`;
        expect(entry.groundTruth.trim().length, `${where} states no ground truth`).toBeGreaterThan(
          0,
        );
        expect(
          entry.justification.trim().length,
          `${where} has no justification`,
        ).toBeGreaterThanOrEqual(MIN_JUSTIFICATION);
      }

      for (const absent of validity.noGroundTruth) {
        expect(
          absent.reason.trim().length,
          `${validity.corpus}.${absent.field} is absent for no stated reason`,
        ).toBeGreaterThanOrEqual(MIN_JUSTIFICATION);
      }
    }
  });

  it('covers all three corpora, including the one with no labels file — V1.T3', () => {
    const report = renderValidityReport().join('\n');
    for (const corpus of VALIDITY_CORPORA) expect(report).toContain(corpus);
    for (const field of EVAL_FIELDS) expect(report).toContain(field);
    // Every line carries either a validity or the no-ground-truth marker, so no
    // field is named in the report without an answer next to it.
    expect(report).toContain('no_ground_truth');
    expect(report).toContain('different_concept');
    expect(report).toContain('comparable');
  });
});

describe('what the declarations actually say', () => {
  it('marks the two OParl fields that measure a different concept', () => {
    const oparl = validityFor('oparl');
    expect(excludedFields(oparl).map((entry) => entry.field).sort()).toEqual([
      'aktenzeichen',
      'bescheid_date',
    ]);
    expect(comparableFields(oparl)).toEqual(['issuing_authority']);
  });

  it('names the concepts rather than gesturing at them', () => {
    const oparl = validityFor('oparl');
    const byField = new Map(oparl.fields.map((entry) => [entry.field, entry]));
    expect(byField.get('aktenzeichen')?.groundTruth).toContain('Drucksachennummer');
    expect(byField.get('bescheid_date')?.justification).toContain('Bescheiddatum');
  });

  it('says OParl has no deadline ground truth at all, rather than scoring it', () => {
    const oparl = validityFor('oparl');
    expect(oparl.noGroundTruth.map((entry) => entry.field)).toEqual(['deadline_end']);
    expect(comparableFields(oparl)).not.toContain('deadline_end');
  });

  it('keeps every synthetic field comparable, and says why the deadline is weak', () => {
    const synthetic = validityFor('synthetic');
    expect(comparableFields(synthetic).sort()).toEqual([...EVAL_FIELDS].sort());
    const deadline = synthetic.fields.find((entry) => entry.field === 'deadline_end');
    // The concept matches; the *independence* does not, and the justification
    // has to say so — V4.T1 states the same limitation in the README.
    expect(deadline?.justification).toMatch(/twin implementation/i);
  });

  it('scores XFUND-DE on no extraction field, and says that is why', () => {
    const xfund = validityFor('xfund-de');
    expect(comparableFields(xfund)).toEqual([]);
    expect(xfund.noGroundTruth.map((entry) => entry.field).sort()).toEqual([...EVAL_FIELDS].sort());
    for (const absent of xfund.noGroundTruth) expect(absent.reason).toMatch(/form-understanding/i);
  });
});

describe('the notes printed next to a table', () => {
  const oparl = validityFor('oparl');
  const lines = renderValidityNotes(excludedFields(oparl), oparl.noGroundTruth);

  it('names every excluded field with its reason — V1.T2', () => {
    const text = lines.join('\n');
    for (const entry of excludedFields(oparl)) {
      expect(text).toContain(entry.field);
      expect(text).toContain(entry.justification);
    }
  });

  it('names the field with no ground truth too', () => {
    expect(lines.join('\n')).toContain('no ground truth for deadline_end');
  });

  it('never begins a line with a table pipe', () => {
    // F8.S2.T3 pins `pnpm eval --sweep | grep -c '^|'` at exactly 7.
    for (const line of lines) expect(line.startsWith('|')).toBe(false);
  });

  it('groups fields that share one reason into a single line', () => {
    const xfund = validityFor('xfund-de');
    const grouped = renderValidityNotes([], xfund.noGroundTruth);
    expect(grouped).toHaveLength(1);
    for (const field of EVAL_FIELDS) expect(grouped[0]).toContain(field);
  });

  it('prints nothing at all for a corpus with nothing to exclude', () => {
    const synthetic = validityFor('synthetic');
    expect(renderValidityNotes(excludedFields(synthetic), synthetic.noGroundTruth)).toEqual([]);
  });
});

describe('exclusion reaches the metrics, not just the prose', () => {
  const label = (docId: string): GoldenLabel => ({
    doc_id: docId,
    sha256: 'a'.repeat(64),
    source_url: 'file:data/source/x.pdf',
    doctype: 'kommunale_vorlage',
    split: 'dev',
    fields: {
      issuing_authority: 'Stadt Köln',
      aktenzeichen: '1234/2025',
      bescheid_date: '2025-03-10',
    },
    expected_deadline: null,
    label_version: 'v1',
    labelled_at: '2026-08-03T00:00:00.000Z',
    provenance: 'oparl-metadata',
  });

  const labels = [label('oparl-1-000'), label('oparl-1-001')];

  it('scores one field and excludes two, on the OParl contract — V1.T2', () => {
    const report = evaluateSplit(labels, [], 'dev', validityFor('oparl'));
    expect(report.rows.map((row) => row.field)).toEqual(['issuing_authority']);
    expect(report.excluded.map((entry) => entry.field)).toEqual([
      'aktenzeichen',
      'bescheid_date',
    ]);
    expect(report.noGroundTruth.map((entry) => entry.field)).toEqual(['deadline_end']);
  });

  it('is not silent about it — every excluded field is named with its reason', () => {
    const report = evaluateSplit(labels, [], 'dev', validityFor('oparl'));
    const text = renderValidityNotes(report.excluded, report.noGroundTruth).join('\n');
    for (const entry of report.excluded) expect(text).toContain(entry.justification);
  });

  it('scores every field when no contract is supplied, exactly as before V1', () => {
    const report = evaluateSplit(labels, [], 'dev');
    expect(report.rows.map((row) => row.field)).toEqual([...EVAL_FIELDS]);
    expect(report.excluded).toEqual([]);
  });
});
