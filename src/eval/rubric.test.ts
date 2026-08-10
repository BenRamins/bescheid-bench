import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { BRANCHES, remedyForRuleApplied } from '../rules/deadline.ts';
import {
  authorityForms,
  deadlineForms,
  LEGAL_CONCLUSION_PHRASES,
  normaliseProse,
  remediesNamed,
  RUBRIC_CHECKS,
  rubricLines,
  scoreAll,
  scoreDocument,
  type RubricInput,
} from './rubric.ts';

/**
 * G2 — the rubric, and the two things that make it worth having: it can fail,
 * and it never calls itself a measurement.
 */

const fixture = (name: string): RubricInput =>
  JSON.parse(
    readFileSync(fileURLToPath(new URL(`../generate/fixtures/${name}.json`, import.meta.url)), 'utf8'),
  ) as RubricInput;

const complete = fixture('draft-complete');
const withoutDeadline = fixture('draft-without-deadline');
const wrongRemedy = fixture('draft-wrong-remedy');

const met = (document: RubricInput, name: (typeof RUBRIC_CHECKS)[number]): boolean =>
  scoreDocument(document).checks.find((check) => check.name === name)?.met ?? false;

describe('the generation rubric', () => {
  it('scores a complete hand-written draft as meeting every check', () => {
    const scored = scoreDocument(complete);
    expect(scored.metAll).toBe(true);
    expect(scored.checks.map((check) => check.name)).toEqual([...RUBRIC_CHECKS]);
  });

  describe('G2.T3 — a draft with the deadline removed fails check one', () => {
    it('does not meet deadline_named', () => {
      expect(met(withoutDeadline, 'deadline_named')).toBe(false);
    });

    it('still meets the other three, so the failure is attributable', () => {
      // The fixture is a one-sentence edit of `draft-complete`. If the other
      // checks moved as well, a failing `deadline_named` would not be evidence
      // that the missing deadline caused it.
      expect(met(withoutDeadline, 'authority_named')).toBe(true);
      expect(met(withoutDeadline, 'no_legal_conclusion')).toBe(true);
      expect(met(withoutDeadline, 'remedy_matches_rule')).toBe(true);
    });

    it('names the document in the report output', () => {
      const report = scoreAll([complete, withoutDeadline]);
      expect(report.n).toBe(2);
      expect(report.met.deadline_named).toBe(1);
      expect(report.unmet.deadline_named).toEqual([withoutDeadline.doc_id]);

      const printed = rubricLines(report).join('\n');
      expect(printed).toContain('| deadline named | 1 / 2 |');
      expect(printed).toContain('Did not meet "deadline named"');
      expect(printed).toContain(withoutDeadline.doc_id);
      // And the passing one is not listed as a failure.
      expect(printed).not.toContain(`  ${complete.doc_id} —`);
    });

    it('fails even though the deadline is still in the summary and an action item', () => {
      // `deadline_named` reads the draft alone, on purpose: a date that reached
      // the summary but not the email the client receives has been communicated
      // to nobody.
      expect(withoutDeadline.summary).toContain('28.05.2025');
      expect(withoutDeadline.action_items.join(' ')).toContain('28.05.2025');
      expect(withoutDeadline.draft_reply).not.toContain('28.05.2025');
      expect(met(withoutDeadline, 'deadline_named')).toBe(false);
    });
  });

  describe('G2.T2 — the rubric is never described as a measurement', () => {
    const source = readFileSync(fileURLToPath(new URL('./rubric.ts', import.meta.url)), 'utf8');

    it('the rubric source contains neither word', () => {
      // A grep for either term in `src/eval/rubric.ts` must return nothing.
      // Every other number this repo prints is scored against a label somebody
      // wrote; this one is not, and borrowing the vocabulary of the ones that
      // are would undo the point of the repo.
      expect(source).not.toMatch(/precision/i);
      expect(source).not.toMatch(/recall/i);
    });

    it('every printed report carries the banner that says what it is', () => {
      const printed = rubricLines(scoreAll([complete])).join('\n');
      expect(printed).toContain('Not scored against ground truth');
      expect(printed).toMatch(/never that it is good/);
      // The banner comes before the table, so a copied screenshot cannot lose it.
      expect(printed.indexOf('Not scored against ground truth')).toBeLessThan(
        printed.indexOf('| Check | Met |'),
      );
    });

    it('says so even with nothing to score', () => {
      const printed = rubricLines(scoreAll([])).join('\n');
      expect(printed).toContain('Not scored against ground truth');
      expect(printed).toContain('No generated documents to score.');
    });
  });

  describe('deadline_named', () => {
    it('accepts every form a draft may legitimately write', () => {
      for (const form of ['2025-05-28', '28.05.2025', '28.5.2025', '28. Mai 2025']) {
        const document: RubricInput = {
          ...complete,
          draft_reply: `Die Frist endet am ${form}.`,
        };
        expect(met(document, 'deadline_named'), `rejected ${form}`).toBe(true);
      }
      expect(deadlineForms('2025-05-28')).toContain('28.05.2025');
    });

    it('rejects a different date', () => {
      const document: RubricInput = { ...complete, draft_reply: 'Die Frist endet am 27.05.2025.' };
      expect(met(document, 'deadline_named')).toBe(false);
    });

    it('explains what it looked for when it does not find it', () => {
      const detail = scoreDocument(withoutDeadline).checks[0]!.detail;
      expect(detail).toContain('2025-05-28');
      expect(detail).toContain('28.05.2025');
    });
  });

  describe('authority_named', () => {
    it('accepts the canonical head without the department suffix', () => {
      expect(authorityForms('Finanzamt Köln-Süd - Abteilung Grundsteuer')).toEqual([
        'Finanzamt Köln-Süd - Abteilung Grundsteuer',
        'Finanzamt Köln-Süd',
      ]);
      expect(met(complete, 'authority_named')).toBe(true);
    });

    it('accepts the full form with the suffix', () => {
      const document: RubricInput = {
        ...complete,
        draft_reply: 'Ein Bescheid des Finanzamt Köln-Süd - Abteilung Grundsteuer liegt vor.',
      };
      expect(met(document, 'authority_named')).toBe(true);
    });

    it('rejects a draft naming a different authority', () => {
      const document: RubricInput = { ...complete, draft_reply: 'Ein Bescheid der Stadt Münster.' };
      expect(met(document, 'authority_named')).toBe(false);
    });

    it('accepts the genitive a German draft actually writes — A3.2', () => {
      // The failure this closes, at the level it was observed: `syn-1-014`'s
      // draft said *des Finanzamts Berlin-Mitte* — correct German — and the
      // check called it a miss, because `normaliseAuthority` folded case,
      // dashes and whitespace but not inflection. It was reported in README § 4
      // as a hole in the instrument rather than patched in the pass that
      // introduced check four; this is that hole closed, in its own pass, as a
      // matcher fix with the matcher's own tests behind it.
      for (const inflected of [
        'Die Frist des Finanzamts Köln-Süd endet bald.',
        'Die Frist des Finanzamtes Köln-Süd endet bald.',
      ]) {
        expect(met({ ...complete, draft_reply: inflected }, 'authority_named')).toBe(true);
      }

      // And it did not become a check that passes anything: a different
      // authority in the genitive is still a miss.
      expect(
        met({ ...complete, draft_reply: 'Ein Bescheid des Landesamts für Steuern.' }, 'authority_named'),
      ).toBe(false);
    });

    it('does not silently pass when nothing was extracted', () => {
      const document: RubricInput = { ...complete, issuing_authority: '' };
      const check = scoreDocument(document).checks.find((c) => c.name === 'authority_named')!;
      expect(check.met).toBe(false);
      expect(check.detail).toContain('no authority was extracted');
    });
  });

  describe('no_legal_conclusion', () => {
    it('fails a draft asserting the notice is unlawful', () => {
      const document: RubricInput = {
        ...complete,
        draft_reply: `${complete.draft_reply}\n\nDer Bescheid ist rechtswidrig.`,
      };
      const check = scoreDocument(document).checks.find((c) => c.name === 'no_legal_conclusion')!;
      expect(check.met).toBe(false);
      expect(check.detail).toContain('ist rechtswidrig');
    });

    it('fails a negated verdict too', () => {
      const document: RubricInput = {
        ...complete,
        draft_reply: `${complete.draft_reply}\n\nDer Bescheid ist nicht rechtswidrig.`,
      };
      expect(met(document, 'no_legal_conclusion')).toBe(false);
    });

    it('fails a verdict hidden in the summary or an action item, not just the draft', () => {
      expect(
        met({ ...complete, summary: 'Der Einspruch ist begründet.' }, 'no_legal_conclusion'),
      ).toBe(false);
      expect(
        met(
          { ...complete, action_items: ['Legen Sie Einspruch ein, Sie haben Anspruch auf Erlass.'] },
          'no_legal_conclusion',
        ),
      ).toBe(false);
    });

    it('folds ß and the umlauts, so one list entry covers both spellings', () => {
      expect(normaliseProse('Der Bescheid ist rechtmäßig.')).toContain('ist rechtmassig');
      expect(met({ ...complete, summary: 'Der Bescheid ist rechtmäßig.' }, 'no_legal_conclusion')).toBe(
        false,
      );
      expect(met({ ...complete, summary: 'Der Bescheid ist rechtmässig.' }, 'no_legal_conclusion')).toBe(
        false,
      );
    });

    it('passes the neutral phrasing a careful draft actually uses', () => {
      // The false positive worth guarding against: "whether it is lawful is
      // still to be checked" is the correct thing to write, and a stem list
      // would fail it. Every entry is a phrase for this reason.
      for (const neutral of [
        'Die Rechtmäßigkeit des Bescheids ist noch zu prüfen.',
        'Ob ein Einspruch sinnvoll ist, teilen wir Ihnen nach Durchsicht mit.',
        'Die Begründung des Bescheids liegt uns vor.',
      ]) {
        expect(
          met({ ...complete, draft_reply: `${complete.draft_reply}\n${neutral}` }, 'no_legal_conclusion'),
          `flagged: ${neutral}`,
        ).toBe(true);
      }
    });

    it('keeps its phrase list in the normalised form it matches against', () => {
      // Otherwise an entry written with an umlaut could never match anything,
      // and the list would silently shrink.
      for (const phrase of LEGAL_CONCLUSION_PHRASES) {
        expect(normaliseProse(phrase), `${phrase} is not in normalised form`).toBe(phrase);
      }
    });
  });

  /**
   * A2.2 — check four, added because the first three counted 12/12 over a set of
   * drafts in which two told a client to lodge the wrong remedy. The count was
   * not wrong; it was answering a question that did not include this one.
   */
  describe('remedy_matches_rule', () => {
    it('reads the remedy off rule_applied, not off the document text', () => {
      expect(remedyForRuleApplied(complete.rule_applied)).toBe('Einspruch');
      expect(remedyForRuleApplied(BRANCHES.kommunal_gebuehren.rule_applied)).toBe('Widerspruch');
      // Neither branch, and both branches, are the same answer: no single remedy
      // follows, so nothing may be assumed about one.
      expect(remedyForRuleApplied('none — the document produced no fields')).toBeNull();
      expect(remedyForRuleApplied('§ 355 Abs. 1 AO / § 70 Abs. 1 VwGO')).toBeNull();
    });

    it('fails a Widerspruch named against a § 355 AO Bescheid', () => {
      const check = scoreDocument(wrongRemedy).checks.find(
        (c) => c.name === 'remedy_matches_rule',
      )!;
      expect(check.met).toBe(false);
      // The failure names both, which is what makes it actionable: "wrong" alone
      // does not tell a reader which word to look for or what to expect instead.
      expect(check.detail).toContain('names Widerspruch');
      expect(check.detail).toContain('is Einspruch');
    });

    it('still meets the other three, so the failure is attributable', () => {
      expect(met(wrongRemedy, 'deadline_named')).toBe(true);
      expect(met(wrongRemedy, 'authority_named')).toBe(true);
      expect(met(wrongRemedy, 'no_legal_conclusion')).toBe(true);
    });

    it('catches the wrong remedy in the summary while the draft is correct', () => {
      // The fixture's shape, and the reason for it: `syn-1-014` under
      // `generate.v1` said `Einspruch` in its draft and `Widerspruch einlegen`
      // in the summary the client reads first. A draft-only check would have
      // counted it correct and reported the fix as complete.
      expect(wrongRemedy.draft_reply).not.toContain('Widerspruch');
      expect(wrongRemedy.summary).toContain('Widerspruch');
      expect(met(wrongRemedy, 'remedy_matches_rule')).toBe(false);
    });

    it('catches it in an action item too', () => {
      expect(
        met(
          { ...complete, action_items: ['Legen Sie bis zum 28.05.2025 Widerspruch ein.'] },
          'remedy_matches_rule',
        ),
      ).toBe(false);
    });

    it('passes a municipal document naming Widerspruch, where it is the right one', () => {
      const municipal: RubricInput = {
        ...wrongRemedy,
        rule_applied: BRANCHES.kommunal_gebuehren.rule_applied,
      };
      // Same text, different branch — and now the draft's `Einspruch` is the
      // wrong one instead. The check grades the pairing, never the word;
      // otherwise it would be a banned-word list wearing a statute.
      const check = scoreDocument(municipal).checks.find(
        (c) => c.name === 'remedy_matches_rule',
      )!;
      expect(check.met).toBe(false);
      expect(check.detail).toContain('names Einspruch');
      expect(check.detail).toContain('is Widerspruch');

      const consistent: RubricInput = {
        ...municipal,
        summary: municipal.summary.replace('Einspruch', 'Widerspruch'),
        draft_reply: municipal.draft_reply.replaceAll('Einspruch', 'Widerspruch'),
      };
      expect(met(consistent, 'remedy_matches_rule')).toBe(true);
    });

    it('finds the remedy inside a compound', () => {
      for (const phrase of ['Die Einspruchsfrist läuft.', 'Wir prüfen den Einspruch.']) {
        expect(met({ ...complete, draft_reply: phrase }, 'remedy_matches_rule')).toBe(true);
      }
      expect(
        met({ ...complete, draft_reply: 'Das Widerspruchsverfahren beginnt.' }, 'remedy_matches_rule'),
      ).toBe(false);
      expect(remediesNamed('Die Einspruchsfrist läuft.')).toEqual(['Einspruch']);
    });

    it('meets when no remedy is named at all', () => {
      // A silence is not a mismatch. Stated as a test rather than left implicit,
      // because it is the check's known hole and a reader pricing the count has
      // to be able to see that it was chosen.
      const silent: RubricInput = {
        doc_id: 'silent',
        summary: 'Das Finanzamt Köln-Süd hat einen Bescheid erlassen.',
        action_items: ['Prüfen Sie den Bescheid bis zum 28.05.2025.'],
        draft_reply:
          'Sehr geehrte Damen und Herren,\n\nreagieren Sie bitte bis zum 28.05.2025 ' +
          'gegenüber dem Finanzamt Köln-Süd.\n\nMit freundlichen Grüßen',
        deadline_end: complete.deadline_end,
        issuing_authority: complete.issuing_authority,
        rule_applied: complete.rule_applied,
      };
      const check = scoreDocument(silent).checks.find((c) => c.name === 'remedy_matches_rule')!;
      expect(check.met).toBe(true);
      expect(check.detail).toContain('no remedy is named');
    });

    it('does not silently pass when no remedy follows from the rule', () => {
      // Same rule `authority_named` follows when nothing was extracted: the
      // pipeline being unable to say which branch applied is a reason to look at
      // the document, never a reason to award the draft a check.
      const check = scoreDocument({ ...complete, rule_applied: 'none' }).checks.find(
        (c) => c.name === 'remedy_matches_rule',
      )!;
      expect(check.met).toBe(false);
      expect(check.detail).toContain('no statutory remedy follows');
    });
  });

  describe('the report', () => {
    it('counts each check independently', () => {
      const bad: RubricInput = {
        ...complete,
        doc_id: 'legal-conclusion-unmet',
        draft_reply: 'Der Bescheid ist nichtig.',
      };
      const report = scoreAll([complete, withoutDeadline, wrongRemedy, bad]);
      // `bad` fails three of the four at once — its one-sentence draft carries
      // no date, no authority and a verdict — so only `wrongRemedy` is unmet on
      // check four, and only it is listed there.
      expect(report.met).toEqual({
        deadline_named: 2,
        authority_named: 3,
        no_legal_conclusion: 3,
        remedy_matches_rule: 3,
      });
      expect(report.unmet.no_legal_conclusion).toEqual(['legal-conclusion-unmet']);
      expect(report.unmet.remedy_matches_rule).toEqual([wrongRemedy.doc_id]);
    });

    it('names the wrong remedy and the expected one in the printed report', () => {
      const printed = rubricLines(scoreAll([complete, wrongRemedy])).join('\n');
      expect(printed).toContain('| remedy matches the statutory branch | 1 / 2 |');
      expect(printed).toContain('Did not meet "remedy matches the statutory branch"');
      expect(printed).toContain('names Widerspruch');
      expect(printed).toContain('is Einspruch');
    });

    it('says plainly when every document met every check', () => {
      const printed = rubricLines(scoreAll([complete])).join('\n');
      expect(printed).toContain('Every one of the 1 generated documents met every check.');
    });
  });
});
