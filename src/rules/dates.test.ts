import { describe, expect, it } from 'vitest';
import {
  addDays,
  addMonthsBgb,
  daysBetween,
  fromGerman,
  isIsoDate,
  isWeekend,
  toGerman,
  weekday,
} from './dates.ts';

/**
 * Direct cover for `src/rules/dates.ts`.
 *
 * These functions carry the statutory arithmetic, and until this file existed
 * they had no colocated test at all — against the repo rule that every rule
 * in `src/rules/` has tests. Their only cover was `deadline-ao.test.ts`, which
 * pins one short-month date, and the differential test in
 * `deadline-accuracy.test.ts`, which **cannot** see a bug here: both sides of
 * that comparison import these same functions, so an error moves them together
 * and the test still reports 100% agreement.
 *
 * `addMonthsBgb` is the one that matters. It is § 188 Abs. 2/3 BGB — the
 * month-end clamp — and dropping the clamp turns a service date of 31 January
 * into a 3 March Fristende, silently, in every branch. All of these pass at the
 * time of writing: this is a regression pin, not a bug report.
 */

describe('addMonthsBgb — § 188 Abs. 2 and Abs. 3 BGB', () => {
  it('keeps the same day number in a month long enough to have one', () => {
    expect(addMonthsBgb('2026-03-15', 1)).toBe('2026-04-15');
    expect(addMonthsBgb('2025-09-29', 1)).toBe('2025-10-29');
  });

  it('clamps to the last day when the target month is shorter — Abs. 3', () => {
    expect(addMonthsBgb('2026-01-31', 1)).toBe('2026-02-28');
    expect(addMonthsBgb('2026-08-31', 1)).toBe('2026-09-30');
    expect(addMonthsBgb('2026-03-31', 1)).toBe('2026-04-30');
  });

  it('clamps to 29 February in a leap year, not 28', () => {
    expect(addMonthsBgb('2024-01-31', 1)).toBe('2024-02-29');
    expect(addMonthsBgb('2024-01-30', 1)).toBe('2024-02-29');
    expect(addMonthsBgb('2024-01-29', 1)).toBe('2024-02-29');
  });

  it('treats a non-leap century correctly — 2100 is not a leap year', () => {
    expect(addMonthsBgb('2100-01-31', 1)).toBe('2100-02-28');
  });

  it('rolls over the year boundary', () => {
    expect(addMonthsBgb('2026-12-31', 1)).toBe('2027-01-31');
    expect(addMonthsBgb('2026-12-15', 1)).toBe('2027-01-15');
  });

  it('does not drift when applied to a date it already clamped', () => {
    // 31 Jan -> 28 Feb -> 28 Mar. The clamp must not make the second step
    // return to 31, which is what a "remember the original day" implementation
    // would do and what the statute does not say.
    const once = addMonthsBgb('2026-01-31', 1);
    expect(once).toBe('2026-02-28');
    expect(addMonthsBgb(once, 1)).toBe('2026-03-28');
  });
});

describe('addDays', () => {
  it('crosses a month boundary', () => {
    expect(addDays('2025-09-29', 3)).toBe('2025-10-02');
  });

  it('crosses a year boundary', () => {
    expect(addDays('2025-12-30', 3)).toBe('2026-01-02');
  });

  it('crosses 29 February in a leap year', () => {
    expect(addDays('2024-02-28', 1)).toBe('2024-02-29');
    expect(addDays('2024-02-28', 2)).toBe('2024-03-01');
    expect(addDays('2026-02-28', 1)).toBe('2026-03-01');
  });

  it('is unaffected by the host timezone', () => {
    // The whole module is UTC-pure; a local-time Date would shift this by a day
    // west of Greenwich. Asserted here so the property has a named home.
    expect(addDays('2026-03-29', 1)).toBe('2026-03-30'); // European DST start
    expect(addDays('2026-10-25', 1)).toBe('2026-10-26'); // European DST end
  });
});

describe('weekday and isWeekend', () => {
  it('numbers days from Sunday', () => {
    expect(weekday('2026-01-04')).toBe(0); // Sunday
    expect(weekday('2026-01-05')).toBe(1); // Monday
    expect(weekday('2026-01-03')).toBe(6); // Saturday
  });

  it('counts Saturday and Sunday as the weekend, and nothing else', () => {
    expect(isWeekend('2026-01-03')).toBe(true);
    expect(isWeekend('2026-01-04')).toBe(true);
    expect(isWeekend('2026-01-05')).toBe(false);
    expect(isWeekend('2026-01-02')).toBe(false);
  });
});

describe('isIsoDate', () => {
  it('accepts a real calendar date', () => {
    expect(isIsoDate('2026-02-28')).toBe(true);
    expect(isIsoDate('2024-02-29')).toBe(true);
  });

  it('rejects a well-formed string that is not a real date', () => {
    // The round-trip check is what catches these; the pattern alone would not.
    expect(isIsoDate('2026-02-30')).toBe(false);
    expect(isIsoDate('2026-02-29')).toBe(false); // 2026 is not a leap year
    expect(isIsoDate('2026-13-01')).toBe(false);
    expect(isIsoDate('2026-00-10')).toBe(false);
  });

  it('rejects anything not in ISO shape', () => {
    expect(isIsoDate('28.02.2026')).toBe(false);
    expect(isIsoDate('2026-2-28')).toBe(false);
    expect(isIsoDate('')).toBe(false);
  });
});

describe('toGerman and fromGerman', () => {
  it('round-trips a date', () => {
    expect(toGerman('2025-09-29')).toBe('29.09.2025');
    expect(fromGerman('29.09.2025')).toBe('2025-09-29');
  });

  it('accepts a single-digit day or month, as a Bescheid may print it', () => {
    expect(fromGerman('1.2.2026')).toBe('2026-02-01');
    expect(fromGerman('01.2.2026')).toBe('2026-02-01');
  });

  it('tolerates whitespace around the separators', () => {
    expect(fromGerman('1. 2. 2026')).toBe('2026-02-01');
    expect(fromGerman('  29.09.2025  ')).toBe('2025-09-29');
  });

  it('returns null rather than coercing a non-date', () => {
    // Rejecting matters more than parsing here: a coerced date moves a statutory
    // deadline without anyone noticing.
    expect(fromGerman('30.02.2026')).toBeNull();
    expect(fromGerman('2025-09-29')).toBeNull();
    expect(fromGerman('irgendwann')).toBeNull();
    expect(fromGerman('29.09.25')).toBeNull();
  });
});

describe('daysBetween', () => {
  it('counts forward and backward', () => {
    expect(daysBetween('2025-09-29', '2025-10-02')).toBe(3);
    expect(daysBetween('2025-10-02', '2025-09-29')).toBe(-3);
    expect(daysBetween('2026-01-01', '2026-01-01')).toBe(0);
  });

  it('is not thrown off by a DST transition', () => {
    // Rounding is what protects this: the interval spans a 23- or 25-hour civil
    // day in a local zone, but these are UTC midnights so it stays exact.
    expect(daysBetween('2026-03-28', '2026-03-30')).toBe(2);
    expect(daysBetween('2026-10-24', '2026-10-26')).toBe(2);
  });
});
