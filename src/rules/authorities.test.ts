import { describe, expect, it } from 'vitest';
import {
  AUTHORITIES,
  authoritiesFor,
  authorityById,
  normaliseAuthority,
  resolveAuthority,
} from './authorities.ts';
import { BUNDESLAENDER, isBundesland } from './holidays.ts';
import { DOCTYPES } from '../contracts/doctype.ts';

/**
 * AMT-69 (C4) — direct cover for `src/rules/authorities.ts`.
 *
 * `normaliseAuthority` had zero test references anywhere in the suite before
 * this file; `resolveAuthority` had two, both incidental (`format.test.ts`,
 * `holidays.test.ts` — checking the Bundesland or the Aktenzeichen template a
 * resolved row carries, never `resolveAuthority`'s own matching rules). This
 * file is the direct cover.
 *
 * **A stale claim, flagged rather than rewritten.** `authorities.ts:186-191`'s
 * docstring on `resolveAuthority` says "an unrecognised authority returns
 * `undefined` and the deadline engine turns that into `unresolved`." That was
 * true before the open-world Land resolution work (R2/AMT-41): today an
 * unrecognised authority falls through to `land.ts`'s cascade
 * (`explicit_land`/`city`/`plz`) and very often still resolves. The module's
 * own header five lines above (`:8-12`) already says the right thing —
 * "Absence from it is reported softly and is no longer, on its own, a reason to
 * refuse a deadline." Per this change's scope, the stale paragraph is flagged
 * here, not edited.
 */

// Built from code points rather than typed as literal characters: several of
// these (HYPHEN vs. NON-BREAKING HYPHEN vs. a plain hyphen-minus) are visually
// indistinguishable, and SOFT HYPHEN renders as nothing at all — a source file
// carrying them as literals would be un-auditable by eye. The hex value is the
// name; `String.fromCodePoint` is just how it becomes a one-character string.
const DASH_CLASS_CODEPOINTS = {
  hyphen: 0x2010,
  nonBreakingHyphen: 0x2011,
  figureDash: 0x2012,
  enDash: 0x2013,
  emDash: 0x2014,
  horizontalBar: 0x2015,
} as const;
const MINUS_SIGN = String.fromCodePoint(0x2212);
const SOFT_HYPHEN = String.fromCodePoint(0x00ad);

describe('normaliseAuthority', () => {
  it('folds the dash class U+2010–U+2015 to a plain hyphen', () => {
    // authorities.ts's own dash-folding regex is the *range* U+2010-U+2015
    // (a bracket expression `first-last`, not a literal list of characters).
    for (const codepoint of Object.values(DASH_CLASS_CODEPOINTS)) {
      const dash = String.fromCodePoint(codepoint);
      expect(normaliseAuthority(`Finanzamt Köln${dash}Süd`)).toBe('finanzamt köln-süd');
    }
  });

  it('does not fold U+2212 MINUS SIGN or U+00AD SOFT HYPHEN — both sit outside the U+2010–U+2015 block', () => {
    // U+00AD was live in prompts/classify.v1.md:30 (backlog item A5 / AMT-63) — the
    // repo's only invisible character, and a real trap for a versioned prompt
    // no reviewer could see in a diff. Fixed in classify.v2.md (the live
    // prompt as of that version bump); v1 stays on disk, un-edited, as its own
    // historical record. The character itself is still worth pinning here,
    // locally constructed rather than read from either file, so a future
    // "helpful" widening of the dash class cannot silently start folding it.
    expect(normaliseAuthority(`Finanzamt Köln${MINUS_SIGN}Süd`)).toBe(`finanzamt köln${MINUS_SIGN}süd`);
    expect(normaliseAuthority(`Finanzamt Köln${SOFT_HYPHEN}Süd`)).toBe(`finanzamt köln${SOFT_HYPHEN}süd`);
  });

  it('collapses whitespace runs to one space and trims the ends', () => {
    expect(normaliseAuthority('  Finanzamt   München  ')).toBe('finanzamt münchen');
    expect(normaliseAuthority('Finanzamt\tMünchen\n')).toBe('finanzamt münchen');
  });

  it('lowercases with German locale rules, and leaves ß untouched', () => {
    expect(normaliseAuthority('FINANZAMT STRASSE')).toBe('finanzamt strasse');
    expect(normaliseAuthority('Straße')).toBe('straße');
  });
});

/**
 * A3.2 — the genitive fold.
 *
 * `des Finanzamts Berlin-Mitte` is correct German naming the same office as
 * `Finanzamt Berlin-Mitte`, and before this the normaliser said otherwise. It
 * was not a hypothetical: the generation rubric's `authority named` check
 * failed `syn-1-014` for writing the authority's name properly, and README § 4
 * carried the false negative as a known hole.
 *
 * The interesting tests here are the ones after the first: a fold that merges
 * two authorities is a worse defect than one that misses an inflection, because
 * a missed match shows up as a failed check and a merge shows up as nothing.
 */
describe('normaliseAuthority — German genitive inflection', () => {
  it('folds genitive -s on the Amt family back to the nominative', () => {
    expect(normaliseAuthority('Amts')).toBe('amt');
    expect(normaliseAuthority('des Finanzamts Berlin-Mitte')).toBe('des finanzamt berlin-mitte');
    expect(normaliseAuthority('Landesamts für Steuern')).toBe('landesamt für steuern');
  });

  it('folds genitive -es on the same family', () => {
    expect(normaliseAuthority('Amtes')).toBe('amt');
    expect(normaliseAuthority('des Finanzamtes Köln-Süd')).toBe('des finanzamt köln-süd');
    expect(normaliseAuthority('Landesamtes für Steuern')).toBe('landesamt für steuern');
  });

  it('makes the inflected form a substring match for the nominative — the failure it exists for', () => {
    // The rubric's check is `haystack.includes(needle)` over the normalised
    // draft, so this is the exact shape of the assertion that was failing.
    const haystack = normaliseAuthority(
      'Die Frist des Finanzamts Berlin-Mitte endet am 10.12.2025.',
    );
    expect(haystack).toContain(normaliseAuthority('Finanzamt Berlin-Mitte'));
  });

  it('leaves the nominative alone, including the -s inside Landesamt', () => {
    expect(normaliseAuthority('Landesamt für Steuern')).toBe('landesamt für steuern');
    expect(normaliseAuthority('Finanzamt Berlin-Mitte')).toBe('finanzamt berlin-mitte');
    expect(normaliseAuthority('Bundesamt für Justiz')).toBe('bundesamt für justiz');
  });

  it('does not merge two authorities that differ by a word-final s — the negative case', () => {
    // `Steuern` and `Steuer` are different words, not an inflection pair, and a
    // rule that stripped any word-final `s` would still keep them apart. These
    // two would not survive one that stripped a trailing `s` from every word,
    // and they are the reason the fold is anchored on the `amt` stem.
    expect(normaliseAuthority('Landesamt für Finanzen')).not.toBe(
      normaliseAuthority('Landesamts für Finanz'),
    );
    expect(normaliseAuthority('Amt für Statistik')).not.toBe(
      normaliseAuthority('Amt für Statistiks'),
    );

    // And the registry's own rows stay twelve distinct strings under the fold —
    // `registry invariants` above asserts that on every run, but the property
    // being claimed here is specifically that *this* rule did not collapse one
    // row onto another.
    const normalised = AUTHORITIES.map((authority) => normaliseAuthority(authority.name));
    expect(new Set(normalised).size).toBe(AUTHORITIES.length);
  });

  it('does not reach inside a compound, including one continuing with an umlaut', () => {
    // `\b` would be wrong here and the fold does not use it: JavaScript's word
    // boundary is ASCII, so it sees a boundary between the `s` and the `ü` of
    // `Amtsübergabe` that German does not have.
    expect(normaliseAuthority('Amtsgericht Charlottenburg')).toBe('amtsgericht charlottenburg');
    expect(normaliseAuthority('Amtsübergabe')).toBe('amtsübergabe');
    expect(normaliseAuthority('Finanzamtsleiter')).toBe('finanzamtsleiter');
  });

  it('folds an inflected form followed by punctuation, not only by a space', () => {
    expect(normaliseAuthority('Schreiben des Finanzamts, Abteilung 3')).toBe(
      'schreiben des finanzamt, abteilung 3',
    );
  });
});

describe('resolveAuthority', () => {
  it('resolves an exact registry name', () => {
    expect(resolveAuthority('Finanzamt München')?.id).toBe('fa-muenchen');
  });

  it('resolves a name carrying its department suffix — golden/CONVENTIONS.md rule 1', () => {
    const authority = resolveAuthority('Finanzamt Köln-Süd - Abteilung Grundsteuer');
    expect(authority?.id).toBe('fa-koeln-sued');
  });

  it('does not let a short registered name shadow a longer one, or the reverse', () => {
    // The two registry names furthest apart in raw length: "Stadt Münster" (14
    // chars) and "Stadt Freiburg im Breisgau" (27). `AUTHORITIES_BY_PREFIX`
    // sorts longest-raw-name-first (the P3 memoisation fix, authorities.ts:206-
    // 208), so Freiburg's entry is tested before Münster's on every lookup —
    // this pins that the ordering still lands each needle on its own row.
    expect(resolveAuthority('Stadt Münster')?.id).toBe('stadt-muenster');
    expect(resolveAuthority('Stadt Freiburg im Breisgau')?.id).toBe('stadt-freiburg');

    // And with the department suffix the label keeps, so the prefix match
    // itself is exercised, not just the exact-name map.
    expect(resolveAuthority('Stadt Münster - Abfallwirtschaftsbetriebe')?.id).toBe('stadt-muenster');
    expect(
      resolveAuthority('Stadt Freiburg im Breisgau - Abfallwirtschaft und Stadtreinigung')?.id,
    ).toBe('stadt-freiburg');
  });

  it('returns undefined for an authority the registry does not know', () => {
    expect(resolveAuthority('Völlig unbekannte Behörde')).toBeUndefined();
  });
});

describe('authoritiesFor and authorityById', () => {
  it('splits the registry six and six by DocType, twelve total', () => {
    expect(AUTHORITIES).toHaveLength(12);
    expect(authoritiesFor('grundsteuer_messbetrag')).toHaveLength(6);
    expect(authoritiesFor('kommunal_gebuehren')).toHaveLength(6);
  });

  it('finds a row by id, and returns undefined for one that does not exist', () => {
    expect(authorityById('fa-muenchen')?.name).toBe('Finanzamt München');
    expect(authorityById('does-not-exist')).toBeUndefined();
  });
});

describe('registry invariants', () => {
  it('has a unique id per row', () => {
    const ids = AUTHORITIES.map((authority) => authority.id);
    expect(new Set(ids).size).toBe(AUTHORITIES.length);
  });

  it('has a unique normalised name per row — no silent shadowing', () => {
    const names = AUTHORITIES.map((authority) => normaliseAuthority(authority.name));
    expect(new Set(names).size).toBe(AUTHORITIES.length);
  });

  it('assigns every row a valid Bundesland', () => {
    for (const authority of AUTHORITIES) {
      expect(isBundesland(authority.bundesland)).toBe(true);
      expect(BUNDESLAENDER).toContain(authority.bundesland);
    }
  });

  it('gives every row an Aktenzeichen template whose length matches its DocType shape', () => {
    // Steuernummer (grundsteuer_messbetrag) is 13 characters; Kassenzeichen
    // (kommunal_gebuehren) is 12 — the two format constants this pins against,
    // per authority rather than as a bare aggregate.
    for (const authority of AUTHORITIES) {
      const length = authority.aktenzeichen.template.length;
      if (authority.doctype === 'grundsteuer_messbetrag') expect(length).toBe(13);
      else expect(length).toBe(12);
    }
  });

  it('assigns every row a known, non-unknown DocType', () => {
    const knownDoctypes = DOCTYPES.filter((doctype) => doctype !== 'unknown');
    for (const authority of AUTHORITIES) {
      expect(knownDoctypes).toContain(authority.doctype);
    }
  });
});
