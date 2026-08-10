import { describe, expect, it } from 'vitest';
import { BRANCHES, serviceFictionDays, deriveDeadline, isWorkingDay } from './deadline.ts';
import { addDays, weekday } from './dates.ts';

/**
 * F6.S1 — the Einspruch deadline on the tax branch.
 *
 * § 122 Abs. 2 Nr. 1 AO gives the (post-PostModG) four-day service fiction,
 * § 108 Abs. 3 AO the working-day shift, § 355 Abs. 1 AO the one-month period.
 * Every Bescheiddatum below is 2025-01-01 or later, so `serviceFictionDays`
 * resolves to 4 throughout — see ADR-0003 and `service-fiction.test.ts` for
 * the pre-reform, three-day side.
 */

const TAX = 'grundsteuer_messbetrag' as const;
const MUNICH = 'Finanzamt München'; // Bayern

function derive(bescheidDate: string, authority = MUNICH) {
  return deriveDeadline({ doctype: TAX, bescheid_date: bescheidDate, authority });
}

describe('the four-day service fiction', () => {
  // Acceptance criterion 1, re-derived under the PostModG four-day text.
  // 2026-03-09 is a Monday; the fourth day is Friday 2026-03-13, itself a
  // working day, so this is still the plain, unshifted reading.
  it('2026-03-09 is served on 2026-03-13 and the Einspruch runs to 2026-04-13', () => {
    const result = derive('2026-03-09');

    expect(result.status).toBe('resolved');
    expect(result.service_date).toBe('2026-03-13');
    expect(result.deadline_end).toBe('2026-04-13');
    // Neither day needed a shift, so the arithmetic is the plain reading.
    expect(weekday('2026-03-13')).toBe(5);
    expect(weekday('2026-04-13')).toBe(1);
  });

  it('adds exactly four days before any shift is considered', () => {
    const result = derive('2026-03-09');
    const step = result.steps.find((s) => s.provision.includes('122'));
    expect(step).toBeDefined();
    expect(serviceFictionDays('2026-03-09')).toBe(4);
    expect(result.steps.some((s) => s.output.includes('2026-03-13'))).toBe(true);
  });

  it('records ordinary post as the service assumption, always', () => {
    expect(derive('2026-03-09').service_assumption).toBe('ordinary_post');
    expect(derive('2025-07-01').service_assumption).toBe('ordinary_post');
  });

  it('names the tax provisions in rule_applied', () => {
    expect(derive('2026-03-09').rule_applied).toBe(BRANCHES[TAX].rule_applied);
    expect(derive('2026-03-09').rule_applied).toContain('§ 122 Abs. 2 Nr. 1 AO');
    expect(derive('2026-03-09').rule_applied).toContain('§ 355 Abs. 1 AO');
  });
});

describe('the working-day shift', () => {
  // Acceptance criterion 2. The test name carries "sunday" for `-t "sunday"`.
  it('moves service to the monday when the fourth day is a sunday, before the month runs', () => {
    // 2026-03-04 is a Wednesday; the fourth day is Sunday 2026-03-08.
    const bescheid = '2026-03-04';
    expect(weekday(bescheid)).toBe(3);
    expect(weekday(addDays(bescheid, 4))).toBe(0);

    const result = derive(bescheid);

    expect(result.service_date).toBe('2026-03-09');
    expect(weekday(result.service_date!)).toBe(1);
    // The month runs from the shifted service date, not from the Sunday: a month
    // from 2026-03-08 would end 2026-04-08, a day earlier than the law allows.
    expect(result.deadline_end).toBe('2026-04-09');
    expect(result.steps.some((s) => s.output.includes('Sonntag'))).toBe(true);
    expect(result.steps.some((s) => s.provision.includes('108 Abs. 3'))).toBe(true);
  });

  it('moves service off a saturday too', () => {
    // 2026-03-03 is a Tuesday; the fourth day is Saturday 2026-03-07.
    const result = derive('2026-03-03');
    expect(weekday(addDays('2026-03-03', 4))).toBe(6);
    expect(result.service_date).toBe('2026-03-09');
    expect(result.steps.some((s) => s.output.includes('Samstag'))).toBe(true);
  });

  it('moves service off a public holiday in the authority Bundesland', () => {
    // Fronleichnam 2026 is 4 June, a Thursday, observed in Bayern.
    const bescheid = '2026-05-31';
    expect(addDays(bescheid, 4)).toBe('2026-06-04');
    const result = derive(bescheid);
    expect(result.service_date).toBe('2026-06-05');
    expect(result.steps.some((s) => s.output.includes('Fronleichnam'))).toBe(true);
  });

  it('moves the end of the period too when it lands on a non-working day', () => {
    // Service 2025-05-02 (Friday) + 1 month = 2025-06-02, a Monday — clean.
    // Pick a case where the month end is a Sunday instead.
    const result = derive('2025-06-03'); // fourth day 2025-06-07, a Saturday
    expect(result.service_date).toBe('2025-06-10');
    expect(result.deadline_end).toBe('2025-07-10');
    expect(isWorkingDay(result.deadline_end!, 'BY')).toBe(true);
  });

  it('always lands the deadline on a working day', () => {
    for (let day = 0; day < 120; day++) {
      const result = derive(addDays('2025-01-01', day));
      expect(result.status).toBe('resolved');
      expect(isWorkingDay(result.deadline_end!, 'BY')).toBe(true);
      expect(isWorkingDay(result.service_date!, 'BY')).toBe(true);
    }
  });
});

describe('the one-month period', () => {
  it('ends on the day of the following month bearing the same number', () => {
    // § 188 Abs. 2 BGB. Service 2026-03-13 → 2026-04-13.
    expect(derive('2026-03-09').deadline_end).toBe('2026-04-13');
  });

  it('ends on the last day of a shorter month', () => {
    // Service 2026-01-30 (Friday) + 1 month would be 30 February; § 188 Abs. 3
    // BGB puts it on 28 February 2026, a Saturday, which then shifts to Monday.
    const result = derive('2026-01-26');
    expect(result.service_date).toBe('2026-01-30');
    expect(result.deadline_end).toBe('2026-03-02');
  });
});

describe('the derivation trace', () => {
  it('numbers its steps consecutively and names a provision on each', () => {
    const result = derive('2026-03-06');
    expect(result.steps.length).toBeGreaterThanOrEqual(4);
    result.steps.forEach((step, index) => {
      expect(step.n).toBe(index + 1);
      expect(step.provision).not.toBe('');
      expect(step.rule).not.toBe('');
      expect(step.output).not.toBe('');
    });
  });
});

describe('refusing to answer', () => {
  it('returns unresolved for an authority it cannot map to a Bundesland', () => {
    const result = derive('2026-03-10', 'Behörde für Irgendwas');
    expect(result.status).toBe('unresolved');
    expect(result.deadline_end).toBeNull();
    expect(result.bundesland).toBeNull();
    expect(result.unresolved_reason).toContain('Bundesland');
  });

  it('returns unresolved when no authority was extracted at all', () => {
    const result = deriveDeadline({ doctype: TAX, bescheid_date: '2026-03-10', authority: null });
    expect(result.status).toBe('unresolved');
    expect(result.deadline_end).toBeNull();
  });

  it('returns unresolved without a usable Bescheiddatum', () => {
    for (const value of [null, '', 'irgendwann', '10.03.2026']) {
      const result = deriveDeadline({ doctype: TAX, bescheid_date: value, authority: MUNICH });
      expect(result.status).toBe('unresolved');
      expect(result.deadline_end).toBeNull();
    }
  });

  it('returns unresolved for an unknown DocType', () => {
    const result = deriveDeadline({
      doctype: 'unknown',
      bescheid_date: '2026-03-10',
      authority: MUNICH,
    });
    expect(result.status).toBe('unresolved');
    expect(result.rule_applied).toContain('DocType unknown');
  });

  it('still records the service assumption when it refuses', () => {
    expect(derive('2026-03-10', 'Behörde für Irgendwas').service_assumption).toBe('ordinary_post');
  });
});
