import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from '../meta/env.ts';
import { deriveDeadline, serviceFictionDays } from './deadline.ts';
import {
  expectedDeadline,
  expectedServiceDate,
  nextWorkingDay,
} from '../synth/expected-deadline.ts';
import { addDays, addMonthsBgb } from './dates.ts';

/**
 * The blind spot in F6.S2.T3, given a home.
 *
 * `deadline-accuracy.test.ts` compares the engine against the generator's twin
 * and calls that a differential test. It is one — for the roll-forward loop and
 * the branch dispatch. It is **not** one for the Bekanntgabefiktion day count,
 * because each side holds its own era branch: get it wrong on both sides the
 * same way and they move together, the comparison reports 100% agreement,
 * `wrong deadlines passed` prints 0 at every threshold and the `deadline_end`
 * row prints precision and recall 1.000. Every published Frist would be wrong
 * by the same offset with the measurement apparatus certifying it — the exact
 * failure mode this artefact exists to
 * prevent.
 *
 * So the day count gets pinned here instead, four ways: its value on both
 * sides of the boundary, the fact the generator agrees with the engine, the
 * fact they would *disagree* if one side moved alone, and the fact the
 * boundary is wired all the way through `deriveDeadline`, not just through the
 * helper functions.
 *
 * **The value is settled, not open.** Four days from 2025-01-01, three before
 * it — the Postrechtsmodernisierungsgesetz (PostModG), verified against the
 * official free text at gesetze-im-internet.de. § 122 Abs. 2 Nr. 1 AO and
 * § 41 Abs. 2 VwVfG both read "am vierten Tage nach der Aufgabe zur Post" as
 * amended; Art. 97 § 1 Abs. 15 EGAO applies the new AO text to everything
 * posted after 2024-12-31, and VwVfG's own commencement provision puts the
 * amended § 41 Abs. 2 in force the same day with no transitional carve-out —
 * one boundary date for both branches. Full citations:
 * `docs/adr/ADR-0003-service-fiction-is-four-days-from-2025.md`.
 */

describe('the Bekanntgabefiktion day count', () => {
  it('is 4 days from 2025-01-01, and 3 days before it', () => {
    // Art. 97 § 1 Abs. 15 EGAO: the four-day text governs everything "nach dem
    // 31. Dezember 2024 zur Post gegeben" — one boundary, both branches.
    expect(serviceFictionDays('2024-12-31')).toBe(3);
    expect(serviceFictionDays('2025-01-01')).toBe(4);
  });

  it('is the same number the generator uses, checked behaviourally', () => {
    // Drive the generator's real `expectedServiceDate` and compare it against
    // the engine's function. The date is chosen so the working-day shift
    // cannot confound the reading: Monday 2026-01-12 plus four days is Friday
    // 2026-01-16, itself a working day in BE, so no roll-forward happens and
    // the offset is directly observable. A generator literal of 3 would
    // return the 15th and fail this.
    const bescheid = '2026-01-12'; // Monday, post-reform
    expect(expectedServiceDate(bescheid, 'BE')).toBe(
      addDays(bescheid, serviceFictionDays(bescheid)),
    );
    expect(expectedServiceDate(bescheid, 'BE')).toBe('2026-01-16');
  });

  it('agrees with the engine on the pre-reform side too', () => {
    // Mirror case below the boundary. Monday 2024-01-08 plus three days is
    // Thursday 2024-01-11, itself a working day in BE — same reasoning, same
    // absence of a confounding shift.
    const bescheid = '2024-01-08'; // Monday, pre-reform
    expect(expectedServiceDate(bescheid, 'BE')).toBe(
      addDays(bescheid, serviceFictionDays(bescheid)),
    );
    expect(expectedServiceDate(bescheid, 'BE')).toBe('2024-01-11');
  });

  it('would produce a different Frist if the two sides disagreed', () => {
    // The discriminating half: prove the pin is load-bearing rather than
    // trivially true. Inverted from this test's pre-settlement shape — the
    // *shipped* answer is now the four-day one; the three-day answer is the
    // hypothetical that would have shipped had the amendment not applied, and
    // it is reconstructed from the same helpers rather than by calling
    // `expectedDeadline` (which reads the post-reform branch for this date).
    const bescheid = '2026-01-06'; // Tuesday, post-reform
    const shipped = expectedDeadline(bescheid, 'BE');
    const hadTheAmendmentNotApplied = nextWorkingDay(
      addMonthsBgb(nextWorkingDay(addDays(bescheid, 3), 'BE'), 1),
      'BE',
    );
    expect(shipped).toBe('2026-02-12');
    expect(hadTheAmendmentNotApplied).toBe('2026-02-09');
    expect(shipped).not.toBe(hadTheAmendmentNotApplied);
  });

  it('keeps the offset in exactly one place in the twin, so a third copy could not hide again', () => {
    // The pre-settlement version of this test only checked that the twin file
    // *mentions* the engine's constant name — true from a comment alone, so a
    // hidden third copy of the offset (a new function reading its own bare
    // `3`/`4` instead of going through the twin's one era branch) would have
    // passed silently. This counts the actual arithmetic instead of a name.
    const twin = readFileSync(join(repoRoot, 'src', 'synth', 'expected-deadline.ts'), 'utf8');
    const code = twin.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');

    // Exactly one era branch, and it lives in `fictionDays`.
    expect(code.match(/\?\s*4\s*:\s*3/g)).toHaveLength(1);
    // Nothing calls `addDays` with a bare 3 or 4 — every caller goes through
    // `fictionDays(bescheidDate)` instead of carrying its own literal.
    expect(code).not.toMatch(/addDays\([^,]+,\s*[34]\s*\)/);
    // And the independence is real, not just asserted in prose: the engine's
    // own identifiers may be *named in a comment* (explaining why they are not
    // imported) but must not appear in code that would hand it the answer.
    expect(code).not.toMatch(/serviceFictionDays|SERVICE_FICTION_REFORM_DATE/);
  });

  it('the boundary is wired end-to-end through deriveDeadline, not just through the helpers', () => {
    // Dec 31 / Jan 1 is the closest possible pair straddling the boundary,
    // but it is a poor discriminator on final `service_date`: 2025-01-01's
    // raw fourth day is Sunday 2025-01-05, which rolls forward through the
    // same Saturday/Sunday run a (buggy) raw third day of Saturday 2025-01-04
    // would — both land on Monday 2025-01-06 or, in a Land observing Heilige
    // Drei Könige, Tuesday 2025-01-07 either way. The working-day shift
    // absorbs the one-day difference regardless of Land, so this asserts on
    // the derivation trace's own step text instead, which states the day
    // count and the raw (pre-shift) date before any absorption happens.
    const dayBefore = '2024-12-31';
    const reformDate = '2025-01-01';
    expect(addDays(dayBefore, 1)).toBe(reformDate);

    const before = deriveDeadline({
      doctype: 'grundsteuer_messbetrag',
      bescheid_date: dayBefore,
      authority: 'Finanzamt München',
    });
    const after = deriveDeadline({
      doctype: 'grundsteuer_messbetrag',
      bescheid_date: reformDate,
      authority: 'Finanzamt München',
    });

    expect(before.status).toBe('resolved');
    expect(after.status).toBe('resolved');
    expect(before.steps.some((s) => s.output.includes('+ 3 Tage → 2025-01-03'))).toBe(true);
    expect(after.steps.some((s) => s.output.includes('+ 4 Tage → 2025-01-05'))).toBe(true);
    expect(before.steps.some((s) => s.rule.includes('am dritten Tag'))).toBe(true);
    expect(after.steps.some((s) => s.rule.includes('am vierten Tag'))).toBe(true);
  });
});
