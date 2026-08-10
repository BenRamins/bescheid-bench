import type { VerwaltungsaktDocType } from '../contracts/doctype.ts';
import type { Bundesland } from './holidays.ts';

/**
 * The authority registry: who issues a Bescheid, in which Bundesland, and what
 * shape its Aktenzeichen takes.
 *
 * **Identity, not geography** — R2. Since `src/rules/land.ts` exists, a
 * Bundesland no longer requires a row here: this table answers *which authority
 * is this*, and it is the only thing that can answer *what shape is its
 * Aktenzeichen*. Absence from it is reported softly and is no longer, on its
 * own, a reason to refuse a deadline.
 *
 * Three separate rules read this one table, which is why it lives in `rules/`
 * rather than in the generator:
 *  - F6.S2 maps an authority to its Bundesland to resolve public holidays. An
 *    authority absent from this table falls through to `land.ts`'s cascade, and
 *    a Land that cannot be determined there yields `unresolved`, never a guess.
 *  - F7.S1 checks an extracted Aktenzeichen against the issuing authority's
 *    format and reports the offending character position.
 *  - F2 generates documents for these authorities.
 */

/**
 * An Aktenzeichen template. `#` is a digit; any other character is the
 * canonical separator at that position. Per `golden/CONVENTIONS.md` a separator
 * may also appear as a space — real notices print both — and the value is kept
 * verbatim, compared exactly.
 */
export interface AktenzeichenFormat {
  template: string;
  description: string;
}

export interface Authority {
  id: string;
  /** Canonical name, without any department suffix. */
  name: string;
  /** Department suffix used by the department-suffixed ambiguity, if any. */
  department: string;
  address: string;
  bundesland: Bundesland;
  doctype: VerwaltungsaktDocType;
  aktenzeichen: AktenzeichenFormat;
}

const STEUERNUMMER: AktenzeichenFormat = {
  template: '###/###/#####',
  description: 'Steuernummer, three digit groups separated by a slash or a space',
};

const KOMMUNAL_AZ: AktenzeichenFormat = {
  template: '##-####-####',
  description: 'Kassenzeichen, three digit groups separated by a hyphen or a space',
};

export const AUTHORITIES: readonly Authority[] = [
  {
    id: 'fa-muenchen',
    name: 'Finanzamt München',
    department: 'Abteilung Grundsteuer',
    address: 'Deroystraße 20, 80335 München',
    bundesland: 'BY',
    doctype: 'grundsteuer_messbetrag',
    aktenzeichen: STEUERNUMMER,
  },
  {
    id: 'fa-berlin-mitte',
    name: 'Finanzamt Berlin-Mitte',
    department: 'Sachgebiet Grundbesitzbewertung',
    address: 'Neue Jakobstraße 6, 10179 Berlin',
    bundesland: 'BE',
    doctype: 'grundsteuer_messbetrag',
    aktenzeichen: STEUERNUMMER,
  },
  {
    id: 'fa-dresden-nord',
    name: 'Finanzamt Dresden-Nord',
    department: 'Abteilung Bewertung',
    address: 'Hansastraße 4, 01097 Dresden',
    bundesland: 'SN',
    doctype: 'grundsteuer_messbetrag',
    aktenzeichen: STEUERNUMMER,
  },
  {
    id: 'fa-koeln-sued',
    name: 'Finanzamt Köln-Süd',
    department: 'Abteilung Grundsteuer',
    address: 'Rolshover Straße 305, 51105 Köln',
    bundesland: 'NW',
    doctype: 'grundsteuer_messbetrag',
    aktenzeichen: STEUERNUMMER,
  },
  {
    id: 'fa-hannover-nord',
    name: 'Finanzamt Hannover-Nord',
    department: 'Sachgebiet Grundsteuer',
    address: 'Vahrenwalder Straße 206, 30165 Hannover',
    bundesland: 'NI',
    doctype: 'grundsteuer_messbetrag',
    aktenzeichen: STEUERNUMMER,
  },
  {
    id: 'fa-stuttgart-ii',
    name: 'Finanzamt Stuttgart II',
    department: 'Abteilung Grundbesitz',
    address: 'Rotebühlplatz 30, 70173 Stuttgart',
    bundesland: 'BW',
    doctype: 'grundsteuer_messbetrag',
    aktenzeichen: STEUERNUMMER,
  },

  {
    id: 'stadt-leipzig',
    name: 'Stadt Leipzig',
    department: 'Amt für Stadtreinigung',
    address: 'Martin-Luther-Ring 4, 04109 Leipzig',
    bundesland: 'SN',
    doctype: 'kommunal_gebuehren',
    aktenzeichen: KOMMUNAL_AZ,
  },
  {
    id: 'stadt-nuernberg',
    name: 'Stadt Nürnberg',
    department: 'Servicebetrieb Öffentlicher Raum',
    address: 'Hauptmarkt 18, 90403 Nürnberg',
    bundesland: 'BY',
    doctype: 'kommunal_gebuehren',
    aktenzeichen: KOMMUNAL_AZ,
  },
  {
    id: 'stadt-potsdam',
    name: 'Landeshauptstadt Potsdam',
    department: 'Fachbereich Abfallwirtschaft',
    address: 'Friedrich-Ebert-Straße 79, 14469 Potsdam',
    bundesland: 'BB',
    doctype: 'kommunal_gebuehren',
    aktenzeichen: KOMMUNAL_AZ,
  },
  {
    id: 'stadt-muenster',
    name: 'Stadt Münster',
    department: 'Abfallwirtschaftsbetriebe',
    address: 'Klemensstraße 10, 48143 Münster',
    bundesland: 'NW',
    doctype: 'kommunal_gebuehren',
    aktenzeichen: KOMMUNAL_AZ,
  },
  {
    id: 'stadt-rostock',
    name: 'Hansestadt Rostock',
    department: 'Amt für Umweltschutz',
    address: 'Neuer Markt 1, 18055 Rostock',
    bundesland: 'MV',
    doctype: 'kommunal_gebuehren',
    aktenzeichen: KOMMUNAL_AZ,
  },
  {
    id: 'stadt-freiburg',
    name: 'Stadt Freiburg im Breisgau',
    department: 'Abfallwirtschaft und Stadtreinigung',
    address: 'Rathausplatz 2, 79098 Freiburg im Breisgau',
    bundesland: 'BW',
    doctype: 'kommunal_gebuehren',
    aktenzeichen: KOMMUNAL_AZ,
  },
];

export function authoritiesFor(doctype: VerwaltungsaktDocType): readonly Authority[] {
  return AUTHORITIES.filter((a) => a.doctype === doctype);
}

export function authorityById(id: string): Authority | undefined {
  return AUTHORITIES.find((a) => a.id === id);
}

/**
 * German genitive inflection on the `-amt` family, folded to the nominative.
 *
 * `des Finanzamts Berlin-Mitte` is correct German and names the same office as
 * `Finanzamt Berlin-Mitte`. A normaliser that folds case, dashes and whitespace
 * but not inflection reports that the text does not name it — and that was a
 * live false negative rather than a hypothetical: the generation rubric's
 * `authority named` check failed `syn-1-014` for writing the authority's name
 * correctly, and README § 4 carried the failure as a known hole.
 *
 * **Anchored on the `amt` stem and a word boundary, not on a bare trailing
 * `s`.** Both halves of that are load-bearing:
 *
 * - `-amts` and `-amtes` are the whole of the genitive for this family
 *   (`Amt`/`Amts`/`Amtes`, `Finanzamt`, `Landesamt`, `Ordnungsamt`, …), so the
 *   rule needs nothing wider to do its job; and
 * - a rule that stripped any word-final `s` would fold `Landesamt für Steuern`
 *   onto `Landesamt für Steuer` and `Amt für Statistik` onto `Amt für
 *   Statistiks` — different strings that are not inflections of each other. A
 *   matcher that merges two authorities is a worse defect than one that misses
 *   an inflection, because the miss is visible in a count and the merge is not.
 *
 * `Landesamt` is left alone by construction: its `s` is not word-final, so only
 * `Landesamts`/`Landesamtes` are rewritten, and both back to `Landesamt`. Nor
 * can the rule reach inside a compound — `Amtsgericht` and `Amtsübergabe` are
 * one word each and keep their `s`.
 *
 * The trailing guard is `(?!\p{L})` and not `\b`, because JavaScript's `\b` is
 * ASCII: it sees the `ü` of `Amtsübergabe` as a non-word character, finds a
 * boundary that is not there in German, and folds the compound. The suffix
 * carries no variable-length prefix for the same class of reason — a `\p{L}*`
 * in front of `amt` makes every failing start position re-walk the word, which
 * is the backtracking shape `src/eval/rubric.ts` already carries a note about.
 *
 * Only this family is folded. German has other genitives (`des Kreises`, `des
 * Landkreises`), and they are deliberately not covered: no authority this repo
 * matches has produced one, and a fold nobody has seen fail is a rule written
 * against a guess.
 */
const GENITIVE_AMT = /amt(?:es|s)(?!\p{L})/gu;

/** Normalisation used for authority matching, per `golden/CONVENTIONS.md`. */
export function normaliseAuthority(value: string): string {
  return value
    .replace(/[‐-―]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('de-DE')
    .replace(GENITIVE_AMT, 'amt');
}

/**
 * Resolve a printed authority string back to the registry. The match is
 * whitespace- and case-insensitive and tolerates a department suffix, because
 * the label keeps the department while the letterhead may wrap it onto its own
 * line. Nothing is guessed: an unrecognised authority returns `undefined` and
 * the deadline engine turns that into `unresolved`.
 */
/**
 * Built once, at module load, rather than per call.
 *
 * The previous shape copied the table, re-sorted it and re-normalised every row
 * on every invocation — and `resolveAuthority` runs two to three times per
 * document. At today's twelve rows that is 9.8 µs and invisible. ADR-0001 puts
 * Germany's ~11 000 Gemeinden behind this lookup, where the identical algorithm
 * measures 6.39 ms per call. The registry is a module constant, so there is
 * nothing to rebuild.
 */
const AUTHORITY_BY_NAME = new Map(AUTHORITIES.map((a) => [normaliseAuthority(a.name), a]));

/** Longest name first, so "Stadt Münster" cannot shadow a longer sibling. */
const AUTHORITIES_BY_PREFIX: readonly { normalised: string; authority: Authority }[] = AUTHORITIES
  .map((authority) => ({ normalised: normaliseAuthority(authority.name), authority }))
  .sort((a, b) => b.authority.name.length - a.authority.name.length);

export function resolveAuthority(printed: string): Authority | undefined {
  const needle = normaliseAuthority(printed);
  const exact = AUTHORITY_BY_NAME.get(needle);
  if (exact) return exact;
  return AUTHORITIES_BY_PREFIX.find((entry) => needle.startsWith(entry.normalised))?.authority;
}
