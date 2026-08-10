import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IsoDate } from './dates.ts';
import type { Bundesland } from './holidays.ts';
import type * as HolidaysModule from './holidays.ts';
import type { ExtractedFields } from '../contracts/fields.ts';
import { addDays } from './dates.ts';
import { deriveDeadline } from './deadline.ts';
import { runChecks } from './checks.ts';
import { computeSignals } from '../confidence/signals.ts';
import { gate } from '../gate/gate.ts';
import { nextWorkingDay } from '../synth/expected-deadline.ts';

/**
 * AMT-70 (C6) — the guard-exhaustion regression test.
 *
 * The code fix predates this test: `shiftToWorkingDay` (deadline.ts:176-206)
 * already returns `IsoDate | null` and both call sites (`:294`, `:319`) already
 * convert `null` into `unresolved(...)`, landed in `f1c8ca4`. What was missing
 * was coverage — nothing in the suite ever drove the guard to exhaustion, so
 * deleting the two `if (… === null)` blocks and reverting the return type to
 * `IsoDate` would leave every other test green. That is exactly the failure
 * mode this artefact exists to prevent: a wrong
 * deadline — here, a Saturday or a holiday stamped `resolved` — passing the
 * gate with nothing to catch it.
 *
 * **Why it needs a mock.** The longest real run of consecutive non-working days
 * in `HOLIDAY_RULES` is four (Karfreitag/Sat/Ostersonntag/Ostermontag in BB), and
 * `deadline-ao.test.ts:102-109` already sweeps 120 consecutive Bescheid dates
 * asserting `resolved` throughout — the exhaustion path is unreachable through
 * real data by construction. `vi.mock('./holidays.ts')` forces specific dates to
 * read as a holiday without touching production code, so the guard can be driven
 * to its 14-day limit on demand.
 *
 * This is the first use of `vi.mock` (module-level mocking) in the repo — *not*
 * the first use of `vi` overall: `vi.stubEnv`/`vi.unstubAllEnvs` already appear
 * in `isolation.test.ts`, `generate.test.ts` and `fixture.test.ts` for
 * environment-variable redirection. Noted here so the
 * module-mocking seam reads as a deliberate, scoped choice — and it is why this
 * lives in its own file: `vi.mock` is file-scoped, and must not leak the mocked
 * `holidayName`/`isPublicHoliday` into the statutory tests in
 * `deadline-ao.test.ts` or `deadline-accuracy.test.ts`.
 */

const { forcedHolidays } = vi.hoisted(() => ({ forcedHolidays: new Set<string>() }));

vi.mock('./holidays.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof HolidaysModule>();
  return {
    ...actual,
    holidayName: (date: IsoDate, land: Bundesland) =>
      forcedHolidays.has(date) ? 'Testfeiertag' : actual.holidayName(date, land),
    isPublicHoliday: (date: IsoDate, land: Bundesland) =>
      forcedHolidays.has(date) || actual.isPublicHoliday(date, land),
  };
});

// Both symbols are mocked because both are load-bearing: `nonWorkingReason`
// (deadline.ts:156-162) reads `holidayName`, and `expected-deadline.ts`'s
// `nextWorkingDay` — exercised below — reads `isPublicHoliday` directly.

const TAX = 'grundsteuer_messbetrag' as const;
const MUNICH = 'Finanzamt München'; // Bayern (BY)
const NOW = new Date('2026-07-29T00:00:00.000Z');

/** Force `count` consecutive ISO dates, starting at `from`, to read as a holiday. */
function forceNonWorkingRun(from: IsoDate, count: number): void {
  let cursor = from;
  for (let i = 0; i < count; i++) {
    forcedHolidays.add(cursor);
    cursor = addDays(cursor, 1);
  }
}

beforeEach(() => {
  forcedHolidays.clear();
});

describe('guard exhaustion on the service-date shift', () => {
  it('refuses instead of publishing a non-working day when 14 consecutive days are forced', () => {
    const bescheidDate = '2026-03-09'; // Monday; fourth day 2026-03-13 (Friday)
    const fictionDay = addDays(bescheidDate, 4);
    forceNonWorkingRun(fictionDay, 14);

    const result = deriveDeadline({ doctype: TAX, bescheid_date: bescheidDate, authority: MUNICH });

    expect(result.status).toBe('unresolved');
    expect(result.deadline_end).toBeNull();
    expect(result.service_date).toBeNull();
    // Preserved, not null — this is what distinguishes guard exhaustion from the
    // Land-undeterminable refusal, which returns bundesland: null (deadline.ts:247).
    expect(result.bundesland).toBe('BY');
    expect(result.unresolved_reason).toContain('Bekanntgabetag');
    expect(result.unresolved_reason).toContain('Feiertagstabelle');
    // The shift step is never pushed on exhaustion: only the two steps before
    // the shift was attempted (Bekanntgabe, then the raw fiction day).
    expect(result.steps).toHaveLength(2);
  });

  it('resolves normally at exactly 13 consecutive non-working days — the guard bound itself', () => {
    const bescheidDate = '2026-03-09';
    const fictionDay = addDays(bescheidDate, 4); // 2026-03-13
    forceNonWorkingRun(fictionDay, 13); // through 2026-03-25; 2026-03-26 stays real

    const result = deriveDeadline({ doctype: TAX, bescheid_date: bescheidDate, authority: MUNICH });

    // An off-by-one in either direction fails this: one fewer forced day and the
    // guard would settle earlier without exercising the boundary; one more and
    // this becomes the exhaustion case above.
    expect(result.status).toBe('resolved');
    expect(result.service_date).toBe(addDays(fictionDay, 13));
  });
});

describe('guard exhaustion on the Fristende shift', () => {
  it('refuses instead of publishing a non-working day, leaving the service date intact', () => {
    const bescheidDate = '2026-03-09';
    // The service-date window is left clean (2026-03-13 is a real working day),
    // so only the Fristende shift, one month later, is forced to exhaust.
    const periodEnd = '2026-04-13';
    forceNonWorkingRun(periodEnd, 14);

    const result = deriveDeadline({ doctype: TAX, bescheid_date: bescheidDate, authority: MUNICH });

    expect(result.status).toBe('unresolved');
    expect(result.deadline_end).toBeNull();
    // The partial derivation survives — service_date is the 5th argument to
    // `unresolved()` at deadline.ts:326, and it is not the default `null`.
    expect(result.service_date).toBe('2026-03-13');
    expect(result.bundesland).toBe('BY');
    expect(result.unresolved_reason).toContain('Fristende');
    expect(result.steps.some((step) => step.rule.includes('einen Monat'))).toBe(true);
  });
});

describe('the refusal reaches the gate', () => {
  it('deadline_resolved fails hard, and the document is held at every threshold', () => {
    const bescheidDate = '2026-03-09';
    const fictionDay = addDays(bescheidDate, 4);
    forceNonWorkingRun(fictionDay, 14);

    const deadline = deriveDeadline({ doctype: TAX, bescheid_date: bescheidDate, authority: MUNICH });
    expect(deadline.status).toBe('unresolved');

    const span = (value: string) => ({ start: 0, end: value.length });
    const fields: ExtractedFields = {
      issuing_authority: { value: MUNICH, confidence: 0.99, source_span: span(MUNICH) },
      aktenzeichen: { value: '068/297/43699', confidence: 0.99, source_span: span('068/297/43699') },
      bescheid_date: { value: bescheidDate, confidence: 0.99, source_span: span(bescheidDate) },
    };

    // The chain `plausibility.test.ts`'s `priceScenario` also drives: derive ->
    // checks -> signals -> gate. This is the assertion that actually encodes
    // "must not pass the gate," not merely "the engine says unresolved."
    const checks = runChecks({ fields, deadline, now: NOW, ocrSource: 'tesseract' });
    const deadlineResolved = checks.find((check) => check.name === 'deadline_resolved')!;
    expect(deadlineResolved.passed).toBe(false);
    expect(deadlineResolved.severity).toBe('hard');

    const signals = computeSignals({ ocrConfidence: 0.98, ocrFailed: false, fields, repaired: false, checks });
    const outcome = gate({
      signals,
      checks,
      deadlineStatus: deadline.status,
      deadlineUnresolvedReason: deadline.unresolved_reason,
      threshold: 0.5, // the most permissive swept threshold — still held
    });
    expect(outcome.gate_decision).toBe('needs_review');
  });
});

describe('the generator twin', () => {
  it('throws under the same exhaustion — the asymmetry is intentional', () => {
    // Ground truth must fail loudly (a label nobody can compute is worse than no
    // label), while a published derivation must refuse in-band (`unresolved`,
    // not a crash) so the pipeline keeps running over the rest of the corpus.
    // Same mock, same 14-day forced run, opposite failure mode by design —
    // documented at `src/synth/expected-deadline.ts`'s module header and left
    // unchanged here (run-1 decision: the generator twin stays as it is).
    const start = '2026-05-04';
    forceNonWorkingRun(start, 14);

    expect(() => nextWorkingDay(start, 'BY')).toThrow();
  });
});
