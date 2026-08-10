import { describe, expect, it } from 'vitest';
import {
  BUNDESLAENDER,
  bussUndBettag,
  easterSunday,
  holidayName,
  holidaysFor,
  isBundesland,
  isPublicHoliday,
} from './holidays.ts';
import { deriveDeadline } from './deadline.ts';
import { resolveAuthority } from './authorities.ts';
import { addDays, weekday } from './dates.ts';

/**
 * F6.S2.T2 — per-Bundesland public holidays and the authority → Bundesland
 * mapping, with `unresolved` for an authority the registry does not know.
 */

describe('Easter and the days derived from it', () => {
  it('computes Easter Sunday for the years the corpus spans', () => {
    expect(easterSunday(2024)).toBe('2024-03-31');
    expect(easterSunday(2025)).toBe('2025-04-20');
    expect(easterSunday(2026)).toBe('2026-04-05');
    expect(easterSunday(2027)).toBe('2027-03-28');
  });

  it('places Karfreitag, Ostermontag, Himmelfahrt and Pfingstmontag off Easter', () => {
    const table = holidaysFor(2025, 'BE');
    expect(table.get('2025-04-18')).toBe('Karfreitag');
    expect(table.get('2025-04-21')).toBe('Ostermontag');
    expect(table.get('2025-05-29')).toBe('Christi Himmelfahrt');
    expect(table.get('2025-06-09')).toBe('Pfingstmontag');
  });

  it('puts Buss- und Bettag on the Wednesday before 23 November', () => {
    for (const year of [2024, 2025, 2026, 2027]) {
      const date = bussUndBettag(year);
      expect(weekday(date)).toBe(3);
      expect(date < `${year}-11-23`).toBe(true);
      expect(addDays(date, 7) >= `${year}-11-23`).toBe(true);
    }
    expect(isPublicHoliday(bussUndBettag(2025), 'SN')).toBe(true);
    expect(isPublicHoliday(bussUndBettag(2025), 'BY')).toBe(false);
  });
});

describe('the nationwide set', () => {
  it('is observed in every Bundesland', () => {
    for (const land of BUNDESLAENDER) {
      for (const date of ['2025-01-01', '2025-05-01', '2025-10-03', '2025-12-25', '2025-12-26']) {
        expect(isPublicHoliday(date, land)).toBe(true);
      }
    }
  });

  it('recognises the sixteen Länder and nothing else', () => {
    expect(BUNDESLAENDER).toHaveLength(16);
    expect(isBundesland('BY')).toBe(true);
    expect(isBundesland('XX')).toBe(false);
  });
});

// F6 acceptance criterion 3.
describe('the same calendar date in two Bundesländer', () => {
  const FRONLEICHNAM_2025 = '2025-06-19';

  it('is a holiday in Bayern and an ordinary working day in Berlin', () => {
    expect(weekday(FRONLEICHNAM_2025)).toBe(4);
    expect(holidayName(FRONLEICHNAM_2025, 'BY')).toBe('Fronleichnam');
    expect(holidayName(FRONLEICHNAM_2025, 'BE')).toBeUndefined();
  });

  it('shifts the service date for a Bayerisch authority and not for a Berlin one', () => {
    const bescheid = '2025-06-15'; // fourth day is Fronleichnam
    expect(addDays(bescheid, 4)).toBe(FRONLEICHNAM_2025);

    const bavaria = deriveDeadline({
      doctype: 'grundsteuer_messbetrag',
      bescheid_date: bescheid,
      authority: 'Finanzamt München',
    });
    const berlin = deriveDeadline({
      doctype: 'grundsteuer_messbetrag',
      bescheid_date: bescheid,
      authority: 'Finanzamt Berlin-Mitte',
    });

    expect(bavaria.bundesland).toBe('BY');
    expect(berlin.bundesland).toBe('BE');
    // The shift happens in one Land and not the other — the criterion itself.
    expect(bavaria.service_date).toBe('2025-06-20');
    expect(berlin.service_date).toBe(FRONLEICHNAM_2025);
    expect(bavaria.steps.some((s) => s.output.includes('Fronleichnam'))).toBe(true);
    expect(berlin.steps.some((s) => s.output.includes('Fronleichnam'))).toBe(false);

    // Both deadlines land on Monday 2025-07-21 even so: service Thursday and
    // service Friday put the month's end on Saturday and Sunday respectively,
    // and the working-day shift absorbs the difference. A regional holiday does
    // not always move the deadline — see the Reformationstag case below for one
    // that does.
    expect(bavaria.deadline_end).toBe('2025-07-21');
    expect(berlin.deadline_end).toBe('2025-07-21');
  });

  it('moves the deadline itself where the shift is not absorbed', () => {
    // Reformationstag 2025-10-31 is a Friday, observed in Sachsen, not in Bayern.
    expect(weekday('2025-10-31')).toBe(5);
    expect(holidayName('2025-10-31', 'SN')).toBe('Reformationstag');
    expect(holidayName('2025-10-31', 'BY')).toBeUndefined();

    const bescheid = '2025-10-27';
    expect(addDays(bescheid, 4)).toBe('2025-10-31');

    const saxony = deriveDeadline({
      doctype: 'grundsteuer_messbetrag',
      bescheid_date: bescheid,
      authority: 'Finanzamt Dresden-Nord',
    });
    const bavaria = deriveDeadline({
      doctype: 'grundsteuer_messbetrag',
      bescheid_date: bescheid,
      authority: 'Finanzamt München',
    });

    expect(bavaria.service_date).toBe('2025-10-31');
    expect(saxony.service_date).toBe('2025-11-03');
    expect(bavaria.deadline_end).toBe('2025-12-01');
    expect(saxony.deadline_end).toBe('2025-12-03');
    // Same statute, same Bescheiddatum, two days apart because of one Land's
    // holiday. This is why the authority has to be resolved before the deadline.
    expect(saxony.deadline_end).not.toBe(bavaria.deadline_end);
  });

  it('does the same for Reformationstag, which Saxony observes and Bavaria does not', () => {
    expect(holidayName('2025-10-31', 'SN')).toBe('Reformationstag');
    expect(holidayName('2025-10-31', 'BY')).toBeUndefined();
  });
});

describe('the authority to Bundesland mapping', () => {
  it('maps every registered authority to a Bundesland', () => {
    for (const name of ['Finanzamt München', 'Stadt Leipzig', 'Hansestadt Rostock']) {
      const authority = resolveAuthority(name);
      expect(authority).toBeDefined();
      expect(isBundesland(authority!.bundesland)).toBe(true);
    }
  });

  it('maps an authority carrying a department suffix', () => {
    expect(resolveAuthority('Finanzamt Köln-Süd - Abteilung Grundsteuer')?.bundesland).toBe('NW');
  });

  it('returns unresolved for an authority the registry does not know', () => {
    expect(resolveAuthority('Behörde für Irgendwas')).toBeUndefined();

    const result = deriveDeadline({
      doctype: 'kommunal_gebuehren',
      bescheid_date: '2025-06-16',
      authority: 'Behörde für Irgendwas',
    });

    expect(result.status).toBe('unresolved');
    expect(result.deadline_end).toBeNull();
    expect(result.bundesland).toBeNull();
    expect(result.unresolved_reason).toContain('Bundesland');
    // A refusal is still a fully-formed answer.
    expect(result.service_assumption).toBe('ordinary_post');
    expect(result.rule_applied).toContain('VwGO');
  });
});

describe('the municipal branch', () => {
  const bescheid = '2026-03-10';

  it('cites VwVfG and VwGO rather than the AO', () => {
    const municipal = deriveDeadline({
      doctype: 'kommunal_gebuehren',
      bescheid_date: bescheid,
      authority: 'Stadt Nürnberg',
    });
    const tax = deriveDeadline({
      doctype: 'grundsteuer_messbetrag',
      bescheid_date: bescheid,
      authority: 'Finanzamt München',
    });

    expect(municipal.rule_applied).not.toBe(tax.rule_applied);
    expect(municipal.rule_applied).toContain('§ 41 Abs. 2 VwVfG');
    expect(municipal.rule_applied).toContain('§ 31 Abs. 3 VwVfG');
    expect(municipal.rule_applied).toContain('§ 193 BGB');
    expect(municipal.rule_applied).toContain('§ 70 Abs. 1 VwGO');
    expect(tax.rule_applied).toContain('AO');
    expect(municipal.rule_applied).not.toContain('AO');
  });

  it('speaks of Widerspruch where the tax branch speaks of Einspruch', () => {
    const municipal = deriveDeadline({
      doctype: 'kommunal_gebuehren',
      bescheid_date: bescheid,
      authority: 'Stadt Nürnberg',
    });
    expect(municipal.steps.some((s) => s.rule.includes('Widerspruch'))).toBe(true);
    expect(municipal.steps.some((s) => s.rule.includes('Einspruch'))).toBe(false);
  });

  it('produces the same arithmetic as the tax branch, which is the point', () => {
    // Both statutes give a three-day fiction, a working-day shift and one month.
    // Same Land, same date, same answer — only the citation differs.
    const municipal = deriveDeadline({
      doctype: 'kommunal_gebuehren',
      bescheid_date: bescheid,
      authority: 'Stadt Nürnberg', // BY
    });
    const tax = deriveDeadline({
      doctype: 'grundsteuer_messbetrag',
      bescheid_date: bescheid,
      authority: 'Finanzamt München', // BY
    });
    expect(municipal.deadline_end).toBe(tax.deadline_end);
    expect(municipal.service_date).toBe(tax.service_date);
  });
});
