import { describe, expect, it } from 'vitest';
import type { Manifest } from '../corpus/manifest.ts';
import { formatCounts, validateGolden } from './validate.ts';

/**
 * F1 spec rule 5: schema conformance, one split per document, no empty field
 * values, and a label for every manifest row.
 */

const VALID = {
  doc_id: 'syn-1-000',
  sha256: 'a'.repeat(64),
  source_url: 'file:data/source/syn-1-000.pdf',
  doctype: 'grundsteuer_messbetrag',
  split: 'dev',
  fields: {
    issuing_authority: 'Finanzamt München',
    aktenzeichen: '143/271/50815',
    bescheid_date: '2025-03-10',
  },
  expected_deadline: '2025-04-14',
  label_version: 'synthetic-1',
  labelled_at: '2026-01-01T00:00:00.000Z',
  provenance: 'synthetic',
};

function manifestOf(docIds: string[]): Manifest {
  return {
    version: 1,
    provenance: 'synthetic',
    generated_by: 'test',
    documents: docIds.map((doc_id) => ({
      doc_id,
      source_url: `file:data/source/${doc_id}.pdf`,
      expected_sha256: 'a'.repeat(64),
      doctype_hint: 'grundsteuer_messbetrag' as const,
      tier: 'clean' as const,
    })),
  };
}

const line = (overrides: Record<string, unknown> = {}): string =>
  JSON.stringify({ ...VALID, ...overrides });

describe('validate:golden', () => {
  it('accepts a well-formed label set and counts it per split', () => {
    const report = validateGolden(
      [line(), line({ doc_id: 'syn-1-001', split: 'test' })],
      manifestOf(['syn-1-000', 'syn-1-001']),
    );
    expect(report.ok).toBe(true);
    expect(formatCounts(report.counts)).toBe('dev: 1, test: 1');
    expect(formatCounts(report.counts)).toMatch(/dev: [0-9]+, test: [0-9]+/);
  });

  it('rejects a line that is not valid JSON', () => {
    const report = validateGolden(['{oops'], manifestOf([]));
    expect(report.ok).toBe(false);
    expect(report.violations[0]).toContain('not valid JSON');
  });

  it('rejects a label that violates the schema', () => {
    const report = validateGolden([line({ sha256: 'too-short' })], manifestOf(['syn-1-000']));
    expect(report.ok).toBe(false);
    expect(report.violations.join(' ')).toContain('sha256');
  });

  it('rejects an empty field value', () => {
    const report = validateGolden(
      [line({ fields: { ...VALID.fields, aktenzeichen: '   ' } })],
      manifestOf(['syn-1-000']),
    );
    expect(report.ok).toBe(false);
    expect(report.violations.join(' ')).toMatch(/aktenzeichen/);
  });

  it('rejects the same document appearing in two splits', () => {
    const report = validateGolden([line(), line({ split: 'test' })], manifestOf(['syn-1-000']));
    expect(report.ok).toBe(false);
    expect(report.violations.join(' ')).toContain('duplicate label for syn-1-000');
  });

  it('rejects a manifest row with no label', () => {
    const report = validateGolden([line()], manifestOf(['syn-1-000', 'syn-1-099']));
    expect(report.ok).toBe(false);
    expect(report.violations.join(' ')).toContain('syn-1-099 has no label');
  });

  it('rejects a label with no manifest row', () => {
    const report = validateGolden([line()], manifestOf([]));
    expect(report.ok).toBe(false);
    expect(report.violations.join(' ')).toContain('has no matching manifest row');
  });

  it('allows null fields only where the doctype is unknown', () => {
    const adversarial = validateGolden(
      [line({ doc_id: 'adversarial-1-empty', doctype: 'unknown', fields: null, expected_deadline: null })],
      manifestOf(['adversarial-1-empty']),
    );
    expect(adversarial.ok).toBe(true);

    const bad = validateGolden([line({ fields: null })], manifestOf(['syn-1-000']));
    expect(bad.ok).toBe(false);
    expect(bad.violations.join(' ')).toContain('must carry field values');
  });

  // AMT-44 — a labeller may declare a deadline not yet computed and still
  // pass validation; the count is reported, never a violation.
  it('validates a partly-labelled corpus ok, and counts the deadline_unlabelled rows', () => {
    const report = validateGolden(
      [
        line(),
        line({
          doc_id: 'real-0001',
          provenance: 'human',
          expected_deadline: null,
          deadline_unlabelled: true,
        }),
      ],
      manifestOf(['syn-1-000', 'real-0001']),
    );
    expect(report.ok).toBe(true);
    expect(report.deadlineUnlabelled).toBe(1);
  });

  it('counts zero deadline_unlabelled rows when every deadline is labelled', () => {
    const report = validateGolden([line()], manifestOf(['syn-1-000']));
    expect(report.ok).toBe(true);
    expect(report.deadlineUnlabelled).toBe(0);
  });
});
