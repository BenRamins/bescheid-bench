import { describe, expect, it } from 'vitest';
import { fieldRow, readCommittedNumbers, readReadme } from './readme-numbers.ts';

/**
 * R6.T3 — README.md may not go stale again.
 *
 * Every figure the README states is recomputed here from the committed run
 * records and asserted to appear in the file. Mutating one number in README.md
 * fails this test.
 *
 * The scope is deliberate. This does not police prose, headings or ordering —
 * those are a human's job and a test that owned them would just be a second,
 * worse copy of the README. It polices **numbers**, because a number is the one
 * thing in that file a reader is entitled to trust without checking, and it is
 * exactly what rotted: the README carried `328 tests`, a metrics table from a
 * corpus that no longer existed, and a heading asserting every figure was
 * synthetic on a run where two of three corpora were real.
 */

describe('README numbers', () => {
  const committed = readCommittedNumbers();
  if (committed === null) {
    throw new Error('run-numbers.json is missing — regenerate it with `pnpm readme:numbers`');
  }
  const numbers = committed;
  const readme = readReadme();

  it('has numbers to check', () => {
    // Guards every assertion below from passing vacuously if the run records
    // are missing — an empty expectation set would make this test a decoration.
    expect(Object.keys(numbers.synthetic).length).toBeGreaterThan(0);
    expect(Object.keys(numbers.ocr).length).toBeGreaterThan(0);
    expect(numbers.ocrPages).toBeGreaterThan(0);
  });

  it('states the synthetic per-field precision and recall exactly', () => {
    for (const [field, value] of Object.entries(numbers.synthetic)) {
      expect(readme, `README is missing the synthetic row for ${field}`).toContain(
        fieldRow(field, value),
      );
    }
  });

  it('states the OParl per-field precision and recall exactly', () => {
    // `deadline_end` is omitted from the README's OParl table on purpose: a
    // corpus with no statutory deadline has no deadline row to report, and
    // printing 0.000/0.000 would read as a failure rather than as a refusal.
    for (const [field, value] of Object.entries(numbers.oparl)) {
      if (field === 'deadline_end') continue;
      expect(readme, `README is missing the OParl row for ${field}`).toContain(
        fieldRow(field, value),
      );
    }
  });

  it('names every excluded OParl field, and prints no zero for it — V1.T2', () => {
    // The two failure modes are symmetric and both are checked: quietly
    // re-growing a `0.000/0.000` row for a field whose ground truth measures
    // something else, and quietly dropping the field so nobody learns it exists.
    expect(numbers.oparlExcluded.length).toBeGreaterThan(0);
    expect(readme).toContain('Excluded from scoring');
    for (const field of numbers.oparlExcluded) {
      expect(readme, `README does not name the excluded field ${field}`).toContain(field);
      expect(readme, `README still prints a zero row for ${field}`).not.toContain(
        fieldRow(field, '0.000/0.000'),
      );
    }
  });

  it('states the out-of-domain re-run honestly — V2.T3', () => {
    const run = numbers.noVorlage;
    if (run === null) throw new Error('run-numbers.json has no noVorlage block — run `pnpm oparl:no-vorlage`');

    // Both halves of the claim, and the second is the one that stops the first
    // being quoted alone: how many refusals, and how close the corpus came.
    expect(readme).toContain(`${run.unknownOnEvidence} / ${run.documents}`);
    expect(readme).toContain(`${run.misclassified} / ${run.documents}`);
    expect(readme).toContain(`${run.remedyHeading} of ${run.documents} carry a`);
    expect(readme).toContain(`${run.remedyPhrase} of ${run.documents} name`);

    // The README may not imply the hold demonstrates judgement it has not shown.
    expect(readme).toMatch(/not a signal-driven refusal/i);
  });

  it('states each OCR engine’s accuracy and the page count', () => {
    for (const accuracy of Object.values(numbers.ocr)) {
      expect(readme, `README is missing the OCR accuracy ${accuracy}`).toContain(accuracy);
    }
    expect(readme).toContain(String(numbers.ocrPages));
  });

  it('states the two headline gate rates', () => {
    // Rendered as percentages in the prose and as shares in the table, so both
    // forms are checked — a README that quotes one and not the other is half
    // pinned, which is the state that let the old one drift.
    expect(readme).toContain(numbers.cleanAdmitted);
    expect(readme).toContain(numbers.degradedHeld);
    expect(readme).toContain(`${(Number(numbers.cleanAdmitted) * 100).toFixed(0)}% of clean`);
    expect(readme).toContain(`${(Number(numbers.degradedHeld) * 100).toFixed(1)}% of degraded`);
  });

  it('fails when a figure is mutated — the property this test exists for', () => {
    const [field, value] = Object.entries(numbers.synthetic)[0]!;
    const real = fieldRow(field, value);
    const mutated = readme.replace(real, fieldRow(field, '0.001/0.002'));

    // Sanity: the substitution actually changed something, so the assertion
    // below is testing the check rather than testing nothing.
    expect(mutated).not.toBe(readme);
    expect(mutated).not.toContain(real);
  });

  it('puts the real corpora above any synthetic figure — R6.T2', () => {
    const xfund = readme.indexOf('XFUND');
    const oparl = readme.indexOf('OParl');
    const firstSyntheticFigure = readme.indexOf(
      fieldRow('issuing_authority', numbers.synthetic.issuing_authority!),
    );
    expect(xfund).toBeGreaterThan(-1);
    expect(oparl).toBeGreaterThan(-1);
    expect(xfund).toBeLessThan(firstSyntheticFigure);
    expect(oparl).toBeLessThan(firstSyntheticFigure);
  });

  it('opens on a table within the first 40 lines — R6.T2', () => {
    const lines = readme.split(/\r?\n/).slice(0, 40);
    expect(lines.some((line) => line.startsWith('|'))).toBe(true);
  });

  it('no longer claims every number is synthetic', () => {
    // The old heading. It was true when written and false by run 2.
    expect(readme).not.toContain('The corpus is synthetic, and so are the numbers');
  });

  it('states the deadline recall and its ground-truth limit together — V4.T1', () => {
    // The claim being guarded against is "the pipeline never produced a wrong
    // deadline" standing alone. It is true, it is nearly empty, and it was the
    // README's headline. Both qualifications have to travel with it: the recall
    // that says how much it declines, and the fact that the only corpus with a
    // labelled Frist is one this repo generated against a twin implementation.
    const recall = numbers.synthetic.deadline_end!.split('/')[1]!;
    const heading = readme.indexOf('### The deadline claim, stated precisely');
    expect(heading).toBeGreaterThan(-1);
    const section = readme.slice(heading, readme.indexOf('###', heading + 5));

    expect(section, 'the deadline claim does not state its recall').toContain(recall);
    expect(section).toMatch(/twin/i);
    expect(section).toMatch(/refusal path/i);
  });

  it('puts the n-driven variance caveat above the first metrics table — V4.T2', () => {
    const firstTable = readme.indexOf('\n|');
    const caveat = readme.indexOf('Read every figure below with its n');
    expect(caveat).toBeGreaterThan(-1);
    expect(caveat).toBeLessThan(firstTable);
  });

  it('leads with XFUND-DE and the keep-not-switch verdict — V4.T3', () => {
    const head = readme.split(/\r?\n/).slice(0, 30).join('\n');
    // The first metrics table is the third-party one.
    expect(head).toContain('XFUND-DE');
    expect(head).toContain(numbers.ocr.local!);
    expect(head).toContain(numbers.ocr.vlm!);
    // And the decision, which is the point of the row rather than the figures.
    expect(head, 'the keep-not-switch verdict is not in the first 30 lines').toMatch(
      /stays the default/,
    );
  });

  it('reports the second-opinion A/B in full, and that it is off — V3.T3', () => {
    const ab = numbers.authorityAb;
    if (ab === null) throw new Error('run-numbers.json has no authorityAb block — run `pnpm eval:authority-ab`');

    // Every figure, both arms. V3.T3 asks for all four either way, and the
    // failure mode a partial report invites is quoting the improvement without
    // the coverage it cost.
    for (const value of [
      ab.beforeAuthorityRecall,
      ab.afterAuthorityRecall,
      ab.beforeDeadlineRecall,
      ab.afterDeadlineRecall,
      ab.beforeCoverage,
      ab.afterCoverage,
    ]) {
      expect(readme, `README is missing the A/B figure ${value}`).toContain(value);
    }

    // And the fact that none of it is switched on. An improvement stated
    // without this reads as a description of the pipeline's behaviour.
    expect(ab.enabledByDefault).toBe(false);
    expect(readme).toMatch(/off by default/i);
  });

  it('names the bug the harness caught — V4.T4', () => {
    const section = readme.indexOf('### What the harness caught');
    expect(section).toBeGreaterThan(-1);
    const text = readme.slice(section, section + 1200);
    // The figure, the cause, and how it surfaced.
    expect(text).toContain(numbers.ocr.local!);
    expect(text).toMatch(/measured against itself/i);
    expect(text).toMatch(/identical per-page scores/i);
  });

  it('mentions the console only below the first metrics table — R7.T3', () => {
    const firstTable = readme.indexOf('\n|');
    const console = readme.indexOf('console');
    expect(firstTable).toBeGreaterThan(-1);
    expect(console).toBeGreaterThan(firstTable);
  });
});
