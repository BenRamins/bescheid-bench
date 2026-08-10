import { describe, expect, it } from 'vitest';
import {
  aktenzeichenMatches,
  authorityMatches,
  bescheidDateMatches,
  deadlineMatches,
  normaliseAuthorityForMatch,
} from './match.ts';

/**
 * F1.S3.T2 — one suite per ambiguity that `golden/CONVENTIONS.md` resolves.
 */

describe('convention 1: an authority carrying a department suffix', () => {
  it('keeps the department — it is part of the answer, not noise', () => {
    expect(authorityMatches('Finanzamt Köln-Süd - Abteilung Grundsteuer', 'Finanzamt Köln-Süd')).toBe(
      false,
    );
  });

  it('normalises whitespace and case for matching', () => {
    expect(
      authorityMatches(
        'Finanzamt Köln-Süd - Abteilung Grundsteuer',
        '  finanzamt   köln-süd  -  abteilung grundsteuer ',
      ),
    ).toBe(true);
  });

  it('normalises the dash a letterhead may print as an en dash', () => {
    expect(
      authorityMatches('Stadt Leipzig - Amt für Stadtreinigung', 'Stadt Leipzig – Amt für Stadtreinigung'),
    ).toBe(true);
  });

  it('normalises a line-wrapped department onto one line', () => {
    expect(normaliseAuthorityForMatch('Stadt Münster\nAbfallwirtschaftsbetriebe')).toBe(
      'stadt münster abfallwirtschaftsbetriebe',
    );
  });

  it('does not collapse two genuinely different authorities', () => {
    expect(authorityMatches('Finanzamt Köln-Süd', 'Finanzamt Köln-Nord')).toBe(false);
    expect(authorityMatches('Stadt Münster', 'Stadt Munster')).toBe(false);
  });
});

describe('convention 2: an Aktenzeichen containing spaces', () => {
  it('compares exactly, preserving the spaces verbatim', () => {
    expect(aktenzeichenMatches('143 271 50815', '143 271 50815')).toBe(true);
  });

  it('does not treat a spaced Aktenzeichen as equal to a slashed one', () => {
    expect(aktenzeichenMatches('143 271 50815', '143/271/50815')).toBe(false);
  });

  it('does not trim or collapse whitespace', () => {
    expect(aktenzeichenMatches('143 271 50815', ' 143 271 50815')).toBe(false);
    expect(aktenzeichenMatches('143 271 50815', '143  271  50815')).toBe(false);
  });

  it('catches the canonical OCR damage: an O where a digit belongs', () => {
    expect(aktenzeichenMatches('143/271/50815', '143/271/5O815')).toBe(false);
  });
});

describe('convention 3: a document carrying two dates', () => {
  it('accepts the Bescheiddatum in exact ISO form', () => {
    expect(bescheidDateMatches('2025-03-10', '2025-03-10')).toBe(true);
  });

  it('rejects the payment due date, which is a different day', () => {
    expect(bescheidDateMatches('2025-03-10', '2025-04-15')).toBe(false);
  });

  it('rejects a value that is not a date rather than coercing it', () => {
    expect(bescheidDateMatches('2025-03-10', 'irgendwann')).toBe(false);
    expect(bescheidDateMatches('2025-03-10', '10.03.2025')).toBe(false);
    expect(bescheidDateMatches('2025-02-30', '2025-02-30')).toBe(false);
  });

  it('compares the derived deadline the same way', () => {
    expect(deadlineMatches('2025-04-14', '2025-04-14')).toBe(true);
    expect(deadlineMatches('2025-04-14', '2025-04-13')).toBe(false);
  });
});
