import { describe, expect, it } from 'vitest';
import { planCorpus } from './content.ts';
import { renderDocument } from './render.ts';
import { sha256 } from './generate.ts';
import { toGerman } from '../rules/dates.ts';

/**
 * Spec F2 rule 4 and acceptance criterion 2: the corpus must exhibit each of the
 * three labelling ambiguities `golden/CONVENTIONS.md` resolves, in both DocType
 * pools, so the matcher is exercised by real documents rather than by fixtures.
 */

const CORPUS = planCorpus(24, 1);
const POOLS = ['grundsteuer_messbetrag', 'kommunal_gebuehren'] as const;

describe('injected ambiguities', () => {
  it('carries a department-suffixed authority in each pool', () => {
    for (const doctype of POOLS) {
      const hits = CORPUS.filter(
        (d) => d.doctype === doctype && d.ambiguities.includes('department_suffix'),
      );
      expect(hits.length).toBeGreaterThanOrEqual(1);
      for (const doc of hits) {
        expect(doc.authorityLabel).toContain(doc.authority.name);
        expect(doc.authorityLabel).toContain(doc.authority.department);
        expect(doc.authorityLabel).not.toBe(doc.authority.name);
      }
    }
  });

  it('carries an Aktenzeichen containing spaces in each pool', () => {
    for (const doctype of POOLS) {
      const hits = CORPUS.filter(
        (d) => d.doctype === doctype && d.ambiguities.includes('spaced_aktenzeichen'),
      );
      expect(hits.length).toBeGreaterThanOrEqual(1);
      for (const doc of hits) {
        expect(doc.aktenzeichen).toMatch(/\d \d/);
        // Preserved verbatim: the separator is a space, not the canonical one.
        expect(doc.aktenzeichen).not.toContain('/');
        expect(doc.aktenzeichen).not.toContain('-');
      }
    }
  });

  it('carries a second date labelled as the payment due date in each pool', () => {
    for (const doctype of POOLS) {
      const hits = CORPUS.filter(
        (d) => d.doctype === doctype && d.ambiguities.includes('second_date'),
      );
      expect(hits.length).toBeGreaterThanOrEqual(1);
      for (const doc of hits) {
        expect(doc.paymentDueDate).toBeDefined();
        expect(doc.paymentDueDate! > doc.bescheidDate).toBe(true);
      }
    }
  });
});

describe('ambiguities reach the rendered page', () => {
  it('prints the payment date away from the letterhead and marks it as such', async () => {
    const doc = CORPUS.find((d) => d.ambiguities.includes('second_date'))!;
    const rendered = await renderDocument(doc);
    const lines = rendered.text.split('\n');

    const bescheidLine = lines.findIndex((l) => l.startsWith('Bescheiddatum:'));
    const faelligLine = lines.findIndex((l) => l.startsWith('Fällig am:'));

    expect(bescheidLine).toBeGreaterThanOrEqual(0);
    expect(faelligLine).toBeGreaterThan(bescheidLine);
    expect(lines[bescheidLine]).toContain(toGerman(doc.bescheidDate));
    expect(lines[faelligLine]).toContain(toGerman(doc.paymentDueDate!));
    // The two dates are genuinely different, or the ambiguity is not one.
    expect(doc.paymentDueDate).not.toBe(doc.bescheidDate);
  });
});

describe('byte-level determinism (acceptance criterion 1)', () => {
  it('renders identical bytes for the same planned document', async () => {
    const doc = CORPUS[0]!;
    const first = await renderDocument(doc);
    const second = await renderDocument(doc);
    expect(sha256(first.bytes)).toBe(sha256(second.bytes));
  });

  it('renders identical bytes across two independent plans at the same seed', async () => {
    const replanned = planCorpus(24, 1);
    for (const index of [0, 7, 23]) {
      const a = await renderDocument(CORPUS[index]!);
      const b = await renderDocument(replanned[index]!);
      expect(sha256(a.bytes)).toBe(sha256(b.bytes));
    }
  });
});
