import { describe, expect, it } from 'vitest';
import { DATE_WINDOW, planCorpus } from './content.ts';
import { addDays, isIsoDate, isWeekend } from '../rules/dates.ts';
import { isPublicHoliday } from '../rules/holidays.ts';
import { expectedDeadline } from './expected-deadline.ts';

const CORPUS = planCorpus(24, 1);

describe('seeded content model', () => {
  it('is reproducible: the same seed plans an identical corpus', () => {
    expect(planCorpus(24, 1)).toEqual(CORPUS);
  });

  it('produces a different corpus at a different seed', () => {
    expect(planCorpus(24, 2)).not.toEqual(CORPUS);
  });

  it('splits the corpus across both DocTypes in roughly equal numbers', () => {
    const tax = CORPUS.filter((d) => d.doctype === 'grundsteuer_messbetrag').length;
    const municipal = CORPUS.filter((d) => d.doctype === 'kommunal_gebuehren').length;
    expect(tax).toBe(12);
    expect(municipal).toBe(12);
  });

  it('draws every Bescheiddatum from the fixed historical window', () => {
    for (const doc of CORPUS) {
      expect(isIsoDate(doc.bescheidDate)).toBe(true);
      expect(doc.bescheidDate >= DATE_WINDOW.from).toBe(true);
      expect(doc.bescheidDate <= DATE_WINDOW.to).toBe(true);
    }
  });

  it('gives each authority an Aktenzeichen in that authority format', () => {
    for (const doc of CORPUS) {
      const template = doc.authority.aktenzeichen.template;
      expect(doc.aktenzeichen).toHaveLength(template.length);
      for (const [i, char] of [...template].entries()) {
        const actual = doc.aktenzeichen[i]!;
        if (char === '#') expect(actual).toMatch(/\d/);
        else expect([char, ' ']).toContain(actual);
      }
    }
  });

  it('assigns unique doc ids', () => {
    expect(new Set(CORPUS.map((d) => d.docId)).size).toBe(CORPUS.length);
  });
});

// Spec F2 rule 8. The floors are what make the deadline engine's working-day
// shift observable on real corpus documents rather than only in unit tests.
//
// The bare `4` below (not `3`) is deliberate, not a typo: every date in
// `DATE_WINDOW` is 2025-02-01 or later, entirely inside the four-day fiction
// era PostModG opened on 2025-01-01 (`docs/adr/ADR-0003-service-fiction-is-four-days-from-2025.md`).
// This file does not import the twin's `fictionDays` helper — it recomputes
// the raw offset independently, the same way it always has.
describe('fiction-day distribution (spec rule 8)', () => {
  const weekendFictionDays = CORPUS.filter((d) => d.fictionDay === 'weekend');
  const holidayFictionDays = CORPUS.filter((d) => d.fictionDay === 'holiday');

  it('lands at least four fiction-days on a Saturday or Sunday', () => {
    expect(weekendFictionDays.length).toBeGreaterThanOrEqual(4);
    for (const doc of weekendFictionDays) {
      expect(isWeekend(addDays(doc.bescheidDate, 4))).toBe(true);
    }
  });

  it('lands at least two fiction-days on a German public holiday', () => {
    expect(holidayFictionDays.length).toBeGreaterThanOrEqual(2);
    for (const doc of holidayFictionDays) {
      const fictionDay = addDays(doc.bescheidDate, 4);
      expect(isWeekend(fictionDay)).toBe(false);
      expect(isPublicHoliday(fictionDay, doc.authority.bundesland)).toBe(true);
    }
  });

  it('shifts service off the fiction day exactly when the fiction day is not a working day', () => {
    for (const doc of CORPUS) {
      const fictionDay = addDays(doc.bescheidDate, 4);
      if (doc.fictionDay === 'plain') expect(doc.serviceDate).toBe(fictionDay);
      else expect(doc.serviceDate > fictionDay).toBe(true);
    }
  });

  it('records an expected deadline consistent with its own service date', () => {
    for (const doc of CORPUS) {
      expect(doc.expectedDeadline).toBe(
        expectedDeadline(doc.bescheidDate, doc.authority.bundesland),
      );
      expect(doc.expectedDeadline > doc.serviceDate).toBe(true);
      expect(isWeekend(doc.expectedDeadline)).toBe(false);
      expect(isPublicHoliday(doc.expectedDeadline, doc.authority.bundesland)).toBe(false);
    }
  });
});
