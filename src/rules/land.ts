import { normaliseAuthority, resolveAuthority, type Authority } from './authorities.ts';
import type { Bundesland } from './holidays.ts';

/**
 * Resolving the **Bundesland** — separately from resolving the authority's
 * identity. R2.
 *
 * The deadline engine needs exactly one thing from an issuing authority: whose
 * public holidays apply. Run 1 answered that out of `authorities.ts`, a twelve-row
 * registry, which conflated two questions — *which authority is this?* and
 * *which Land's holidays apply?* — and made the second unanswerable for the
 * ~500 Finanzämter and ~11,000 Gemeinden that are not one of the twelve.
 *
 * This module answers only the second. `authorities.ts` still owns identity, and
 * still owns the Aktenzeichen format, because those genuinely need the row.
 *
 * **What has not changed is the refusal to guess.** F6 spec rule 5 says an
 * authority whose Bundesland cannot be determined yields `unresolved`; that rule
 * is intact, and this module narrows *when* it fires to "the Land is genuinely
 * undeterminable". Everything below is conservative in the same direction:
 *
 * - two candidate Länder inside one method → that method abstains;
 * - two methods disagreeing → `unresolved`, naming both. Disagreement is never
 *   adjudicated, because the tiebreak would be the guess the spec forbids;
 * - the page-derived methods read a window around the sender's own name, never
 *   the whole page — every letter carries a recipient address, routinely in
 *   another Land.
 *
 * The tables admit an entry only where it is unambiguous across all German
 * municipalities. Anything ambiguous is either listed in `CITY_EXCLUSIONS`
 * with its collision named, or simply absent — both abstain.
 *
 * **AMT-68.** Every surviving `city`/`plz` row is now machine-verified against
 * the vendored datasets in `vendor/land-truth/` — `src/rules/land-truth.ts`
 * reads them, `land-truth.test.ts` is the verification, and `LandOutcome`
 * below carries the result forward as `source`, which is what lets
 * `checks.ts`'s `land_source_verified` trust a `city`/`plz` resolution the
 * same way it already trusted `registry`/`explicit_land`. A handful of rows
 * the vendored data cannot settle — a Landkreis or a Stadtteil, not a
 * Gemeinde in its own right — are named in `UNVERIFIED_ENTRIES` and still
 * report `source: 'curated'`, unchanged from before this task.
 */

export type LandMethod = 'registry' | 'explicit_land' | 'city' | 'plz';

/**
 * Where the trust for a resolved Land comes from — `checks.ts`'s
 * `land_source_verified` reads this directly rather than re-deriving it from
 * `method`.
 *
 * - `registry` — one of the twelve rows in `authorities.ts` (method `registry`).
 * - `official_name` — one of the sixteen official Land names, matched verbatim
 *   (method `explicit_land`); nothing curated, nothing to verify.
 * - `verified_table` — `city`/`plz` where the matched row is machine-verified
 *   against `vendor/land-truth/` and not in `UNVERIFIED_ENTRIES`.
 * - `curated` — `city`/`plz` where the matched row **is** in
 *   `UNVERIFIED_ENTRIES`: the vendored data cannot settle it, so it is trusted
 *   no further than before this task.
 */
export type LandSource = 'registry' | 'official_name' | 'verified_table' | 'curated';

export interface LandResolved {
  land: Bundesland;
  method: LandMethod;
  /** Present only for `registry`: identity and Aktenzeichen format come with it. */
  authority?: Authority;
  /** What was read, phrased for a derivation step or a check reason. */
  evidence: string;
  /** AMT-68 — see `LandSource`. */
  source: LandSource;
}

export interface LandUnresolved {
  land: null;
  /** Always names the Bundesland, because that is the word every caller reads for. */
  reason: string;
}

export type LandOutcome = LandResolved | LandUnresolved;

export interface LandName {
  name: string;
  land: Bundesland;
}

/**
 * Bundesland names as they are printed — including the constitutional forms
 * (`Freistaat Bayern`, `Freie und Hansestadt Hamburg`) and the one common
 * abbreviation that is unambiguous.
 *
 * Matched longest-first with the matched span masked out, so `Sachsen` can never
 * fire inside `Sachsen-Anhalt` or `Niedersachsen`, belt-and-braces with the word
 * boundaries in `matchLandNames`.
 */
export const LAND_NAMES: readonly LandName[] = [
  { name: 'baden-württemberg', land: 'BW' },
  { name: 'bayern', land: 'BY' },
  { name: 'freistaat bayern', land: 'BY' },
  { name: 'berlin', land: 'BE' },
  { name: 'brandenburg', land: 'BB' },
  { name: 'bremen', land: 'HB' },
  { name: 'freie hansestadt bremen', land: 'HB' },
  { name: 'hamburg', land: 'HH' },
  { name: 'freie und hansestadt hamburg', land: 'HH' },
  { name: 'hessen', land: 'HE' },
  { name: 'mecklenburg-vorpommern', land: 'MV' },
  { name: 'niedersachsen', land: 'NI' },
  { name: 'nordrhein-westfalen', land: 'NW' },
  { name: 'nrw', land: 'NW' },
  { name: 'rheinland-pfalz', land: 'RP' },
  { name: 'saarland', land: 'SL' },
  { name: 'sachsen', land: 'SN' },
  { name: 'freistaat sachsen', land: 'SN' },
  { name: 'sachsen-anhalt', land: 'ST' },
  { name: 'schleswig-holstein', land: 'SH' },
  { name: 'thüringen', land: 'TH' },
  { name: 'freistaat thüringen', land: 'TH' },
];

/**
 * Place names that identify a Bundesland on their own.
 *
 * Admission rule: the name must be unambiguous across every German
 * municipality. Land capitals, the larger cities, and the places the readiness
 * assessment actually probed. A name that is *not* here abstains, which is the
 * safe direction — the cost of an absent entry is one held document, the cost of
 * a wrong entry is a wrong statutory deadline that passes the gate.
 */
export const CITY_TO_LAND: Readonly<Record<string, Bundesland>> = {
  // Baden-Württemberg
  stuttgart: 'BW',
  karlsruhe: 'BW',
  mannheim: 'BW',
  heidelberg: 'BW',
  heilbronn: 'BW',
  pforzheim: 'BW',
  reutlingen: 'BW',
  konstanz: 'BW',
  tübingen: 'BW',
  // Bayern
  münchen: 'BY',
  nürnberg: 'BY',
  augsburg: 'BY',
  regensburg: 'BY',
  würzburg: 'BY',
  ingolstadt: 'BY',
  erlangen: 'BY',
  bayreuth: 'BY',
  passau: 'BY',
  // Gemeinde Grünwald, Landkreis München — the only municipality of the name.
  grünwald: 'BY',
  // Berlin, Brandenburg, Bremen, Hamburg
  berlin: 'BE',
  potsdam: 'BB',
  cottbus: 'BB',
  bremen: 'HB',
  bremerhaven: 'HB',
  hamburg: 'HH',
  // Hessen
  wiesbaden: 'HE',
  darmstadt: 'HE',
  gießen: 'HE',
  marburg: 'HE',
  hanau: 'HE',
  fulda: 'HE',
  // Mecklenburg-Vorpommern
  rostock: 'MV',
  neubrandenburg: 'MV',
  stralsund: 'MV',
  greifswald: 'MV',
  // Niedersachsen
  hannover: 'NI',
  braunschweig: 'NI',
  osnabrück: 'NI',
  göttingen: 'NI',
  wolfsburg: 'NI',
  salzgitter: 'NI',
  hildesheim: 'NI',
  lüneburg: 'NI',
  celle: 'NI',
  // Nordrhein-Westfalen
  köln: 'NW',
  düsseldorf: 'NW',
  dortmund: 'NW',
  essen: 'NW',
  duisburg: 'NW',
  bochum: 'NW',
  wuppertal: 'NW',
  bielefeld: 'NW',
  bonn: 'NW',
  gelsenkirchen: 'NW',
  mönchengladbach: 'NW',
  aachen: 'NW',
  krefeld: 'NW',
  leverkusen: 'NW',
  solingen: 'NW',
  paderborn: 'NW',
  bottrop: 'NW',
  recklinghausen: 'NW',
  // Rheinland-Pfalz
  mainz: 'RP',
  koblenz: 'RP',
  trier: 'RP',
  kaiserslautern: 'RP',
  worms: 'RP',
  speyer: 'RP',
  // Saarland
  saarbrücken: 'SL',
  völklingen: 'SL',
  // Sachsen
  dresden: 'SN',
  leipzig: 'SN',
  chemnitz: 'SN',
  zwickau: 'SN',
  görlitz: 'SN',
  // Sachsen-Anhalt
  magdeburg: 'ST',
  'dessau-roßlau': 'ST',
  stendal: 'ST',
  // Schleswig-Holstein
  kiel: 'SH',
  lübeck: 'SH',
  flensburg: 'SH',
  neumünster: 'SH',
  norderstedt: 'SH',
  // Thüringen
  erfurt: 'TH',
  jena: 'TH',
  gera: 'TH',
  weimar: 'TH',
};

/**
 * Names that look decisive and are not. Each is a real collision across Länder;
 * the qualified forms in `QUALIFIED_ENTRIES` remain resolvable.
 *
 * Listed rather than merely omitted, so the *stripping* retries in `lookupCity`
 * cannot walk a longer name down onto one of them and resolve it by accident.
 *
 * `schwerin` and `eisenach` were found here by AMT-68's verification against
 * OpenPLZ, not curated in — run 1 had no network and had no way to know that
 * each well-known Land capital/city shares its bare name with a second,
 * genuinely tiny Gemeinde in another Land. Domain knowledge alone would not
 * have surfaced either; this is the check earning its keep.
 */
export const CITY_EXCLUSIONS: readonly string[] = [
  'frankfurt', // Frankfurt am Main (HE) / Frankfurt (Oder) (BB)
  'freiburg', // Freiburg im Breisgau (BW) / Freiburg (Elbe) (NI)
  'halle', // Halle (Saale) (ST) / Halle (Westf.) (NW)
  'münster', // Münster (NW) / Münster in Hessen (HE)
  'neustadt', // a dozen, in RP, SH, BY, NI, SN …
  'oldenburg', // Oldenburg (Oldb) (NI) / Oldenburg in Holstein (SH)
  'offenbach', // Offenbach am Main (HE) / Offenbach an der Queich (RP)
  'fürth', // Fürth (BY) / Fürth im Odenwald (HE)
  'harburg', // Hamburg-Harburg (HH) / Landkreis Harburg (NI) / Harburg in Schwaben (BY)
  'rotenburg', // Rotenburg (Wümme) (NI) / Rotenburg an der Fulda (HE)
  'rothenburg', // Rothenburg ob der Tauber (BY) / Rothenburg (Oberlausitz) (SN)
  'bergen', // Bergen (NI) / Bergen auf Rügen (MV) / Bergen im Chiemgau (BY)
  'burg', // Burg bei Magdeburg (ST) / Burg auf Fehmarn (SH) / Burg im Spreewald (BB)
  'hamm', // Hamm in Westfalen (NW) / Hamm (Sieg) (RP)
  'hagen', // Hagen in Westfalen (NW) / Hagen im Bremischen (NI)
  // AMT-68 — the official municipality list resolves each of these to two
  // Länder, not one; moved out of CITY_TO_LAND, where both had lived unverified.
  'schwerin', // Schwerin, Landeshauptstadt (MV) / Schwerin, Gemeinde in Landkreis Dahme-Spreewald (BB)
  'eisenach', // Eisenach, Stadt (TH) / Eisenach, Gemeinde in Landkreis Altenkirchen (RP)
];

/**
 * The qualified forms — a place name plus the words that disambiguate it, or an
 * administrative prefix that does. Consulted before and during the stripping
 * retries, so `Landkreis Harburg` resolves while bare `Harburg` abstains.
 */
export const QUALIFIED_ENTRIES: Readonly<Record<string, Bundesland>> = {
  'frankfurt am main': 'HE',
  'frankfurt (oder)': 'BB',
  'frankfurt oder': 'BB',
  'freiburg im breisgau': 'BW',
  'halle (saale)': 'ST',
  'halle saale': 'ST',
  'halle (westf.)': 'NW',
  'offenbach am main': 'HE',
  'landkreis harburg': 'NI',
  'hamburg-harburg': 'HH',
  'neustadt an der weinstraße': 'RP',
  'neustadt in holstein': 'SH',
  'rothenburg ob der tauber': 'BY',
  'rotenburg (wümme)': 'NI',
  'bergen auf rügen': 'MV',
  'ludwigshafen am rhein': 'RP',
  'mülheim an der ruhr': 'NW',
  'brandenburg an der havel': 'BB',
};

/**
 * `QUALIFIED_ENTRIES` keys the official municipality list (`vendor/land-truth/`,
 * AMT-68) cannot settle, because the place they name is not a Gemeinde in its
 * own right — a Landkreis, or a Stadtteil folded into a larger city's own
 * registration. Both still resolve a Land through `lookupCity` exactly as
 * before; membership here only ever *removes* trust, in `land_source_verified`
 * (`checks.ts`) — a row can move out of this set by becoming independently
 * verifiable, never the reverse without a re-citation.
 */
export const UNVERIFIED_ENTRIES: ReadonlySet<string> = new Set([
  // A Landkreis, not a Gemeinde — the official municipality list has no row
  // named "Landkreis Harburg" to check the NI claim against.
  'landkreis harburg',
  // A Stadtteil of Hamburg, which registers as the single Gemeinde "Hamburg" —
  // "Hamburg-Harburg" itself is not a separate official name to look up.
  'hamburg-harburg',
]);

/**
 * Two-digit postcode prefixes that lie **wholly** inside one Bundesland.
 *
 * Curated conservatively: a Leitregion that straddles a border is left out
 * entirely rather than assigned to its larger share. Known crossers deliberately
 * absent include `01`/`04` (SN into BB), `14` (BB into Berlin), `21`/`22` (HH
 * into NI and SH), `17`/`19` (MV into BB), `23` (SH into MV), `27`/`28` (NI into
 * HB), `29` (NI into ST), `34`/`37`/`38` (NI/HE into ST and TH), `49` (NI into
 * NW), `53`/`57` (NW into RP), `63`/`65` (HE into BY and RP), `68` (BW into HE),
 * `76` (BW into RP), `88`/`89` (BW into BY), `97` (BY into BW) and `66` (SL into
 * RP). Saarland and Bremen therefore have **no** entry at all, and Hamburg has
 * exactly one.
 *
 * Four more joined that list by measurement rather than by guess, when AMT-68
 * verified every prefix against GeoNames and found each straddle was a real
 * cluster of independently-named places, not a curation guess this project
 * could have made more carefully: `06` (Kyffhäuserkreis — Bad Frankenhausen,
 * Artern and a dozen neighbouring villages sit in Thüringen under a
 * Sachsen-Anhalt postal block), `12` (Schönefeld and the BER airport site sit
 * in Brandenburg under a Berlin block), `48` (the Grafschaft Bentheim towns —
 * Nordhorn, Bad Bentheim, Schüttorf, Emsbüren, Salzbergen, Spelle and more —
 * sit in Niedersachsen under a Nordrhein-Westfalen block), `55`
 * (Mainz-Kostheim and Mainz-Kastel are Wiesbaden Stadtteile, so Hessen, under
 * a Rheinland-Pfalz block). None of the four is close: each carries at least
 * two, and up to twenty-eight, independently-verifiable place rows on the
 * wrong side of the table before removal.
 *
 * PLZ is the lowest-trust method here: it is read only inside the sender window
 * and it is vetoed by any disagreement.
 */
export const PLZ_PREFIX_TO_LAND: Readonly<Record<string, Bundesland>> = {
  '08': 'SN',
  '09': 'SN',
  '10': 'BE',
  '15': 'BB',
  '16': 'BB',
  '39': 'ST',
  '98': 'TH',
  '99': 'TH',
  '18': 'MV',
  '20': 'HH',
  '24': 'SH',
  '25': 'SH',
  '26': 'NI',
  '30': 'NI',
  '31': 'NI',
  '40': 'NW',
  '42': 'NW',
  '44': 'NW',
  '45': 'NW',
  '46': 'NW',
  '47': 'NW',
  '50': 'NW',
  '60': 'HE',
  '61': 'HE',
  '54': 'RP',
  '56': 'RP',
  '67': 'RP',
  '70': 'BW',
  '71': 'BW',
  '72': 'BW',
  '79': 'BW',
  '80': 'BY',
  '81': 'BY',
  '86': 'BY',
  '90': 'BY',
  '93': 'BY',
};

/**
 * Administrative prefixes stripped before a name is looked up. `bad` is
 * deliberately **not** here: Bad Homburg (HE) and Homburg (SL) are different
 * places in different Länder.
 */
const AUTHORITY_PREFIXES: readonly string[] = [
  'freie und hansestadt',
  'freie hansestadt',
  'magistrat der stadt',
  'gemeindeverwaltung',
  'stadtverwaltung',
  'kreisverwaltung',
  'verbandsgemeinde',
  'landeshauptstadt',
  'samtgemeinde',
  'hansestadt',
  'kreisstadt',
  'bezirksamt',
  'finanzamt',
  'landkreis',
  'gemeinde',
  'behörde',
  'stadt',
  'kreis',
  'markt',
  'amt',
];

/** Lines of context read around the sender's own name. Never the whole page. */
const WINDOW_LINES_ABOVE = 2;
const WINDOW_LINES_BELOW = 6;

/** Masks a matched Land name so a shorter one cannot fire inside its span. */
const MASK = ' ';

const LAND_NAMES_LONGEST_FIRST = [...LAND_NAMES].sort((a, b) => b.name.length - a.name.length);
const PREFIXES_LONGEST_FIRST = [...AUTHORITY_PREFIXES].sort((a, b) => b.length - a.length);

/**
 * A German postcode is five digits standing on their own. The guards keep the
 * pattern away from the digit groups in an Aktenzeichen — `068/297/43699` must
 * not read as a Nordrhein-Westfalen postcode.
 */
const POSTCODE = /(?<![\d/\-.])(\d{5})(?![\d/\-.])/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
}

/**
 * Built once, at module load, rather than per call.
 *
 * The previous shape compiled all 22 patterns fresh inside `matchLandNames` on
 * every invocation — once per document that misses the registry, which, once
 * the registry stops being the common case (ADR-0001's ~11,000-Gemeinde
 * world), is *most* documents. Measured: a registry-miss `resolveLand` costs
 * 188.2 µs against 0.7 µs for a registry hit, essentially all regex
 * compilation. The name list is a module constant, so there is nothing to
 * recompile.
 *
 * Flags are `g` only, never `i`: the haystack is already lowercased by
 * `normaliseAuthority` and the boundary classes `[a-zäöüß0-9-]` are
 * lowercase-only, so case-insensitivity would only cost matching speed for no
 * behaviour change. The shared `lastIndex` that comes with `g` is safe only
 * because every pattern here is used exclusively through `String.replace`,
 * which resets `lastIndex` on each call — it becomes a live bug the moment
 * something switches to `.test()`/`.exec()`.
 */
const LAND_PATTERNS: readonly { name: string; land: Bundesland; pattern: RegExp }[] =
  LAND_NAMES_LONGEST_FIRST.map((entry) => ({
    name: entry.name,
    land: entry.land,
    pattern: new RegExp(`(?<![a-zäöüß0-9-])${escapeRegExp(entry.name)}(?![a-zäöüß0-9-])`, 'g'),
  }));

/** Every distinct Land in a set of hits. */
function distinctLands(hits: readonly { land: Bundesland }[]): Bundesland[] {
  return [...new Set(hits.map((hit) => hit.land))];
}

/**
 * Land names printed in the window. Longest-first with span masking, and word
 * boundaries on both sides — so `Berliner Straße` is a street, not Berlin.
 */
export function matchLandNames(text: string): { land: Bundesland; evidence: string }[] {
  let haystack = normaliseAuthority(text);
  const hits: { land: Bundesland; evidence: string }[] = [];

  for (const entry of LAND_PATTERNS) {
    let matched = false;
    haystack = haystack.replace(entry.pattern, (found) => {
      matched = true;
      return MASK.repeat(found.length);
    });
    if (matched) hits.push({ land: entry.land, evidence: entry.name });
  }
  return hits;
}

function stripPrefix(value: string): string {
  for (const prefix of PREFIXES_LONGEST_FIRST) {
    if (value.startsWith(`${prefix} `)) return value.slice(prefix.length + 1).trim();
  }
  return value;
}

/** Drop the last hyphen- or space-separated segment, or `null` when there is none. */
function stripTrailingSegment(value: string): string | null {
  const cut = Math.max(value.lastIndexOf('-'), value.lastIndexOf(' '));
  if (cut <= 0) return null;
  const shorter = value.slice(0, cut).trim();
  return shorter === '' ? null : shorter;
}

/**
 * Look a name up, shortening it a segment at a time when it does not hit.
 *
 * The retry is what turns `Finanzamt Hamburg-Nord` into `hamburg` and
 * `Finanzamt Stuttgart II` into `stuttgart`. It is table-guarded at every step:
 * the exclusion list is consulted *before* the tables, so shortening can never
 * walk a longer name down onto an ambiguous one and resolve it.
 */
function lookupCity(value: string): { land: Bundesland; evidence: string } | null {
  let candidate = value;
  for (let guard = 0; guard < 4; guard++) {
    if (CITY_EXCLUSIONS.includes(candidate)) return null;
    const land = QUALIFIED_ENTRIES[candidate] ?? CITY_TO_LAND[candidate];
    if (land !== undefined) return { land, evidence: candidate };

    const shorter = stripTrailingSegment(candidate);
    if (shorter === null) return null;
    candidate = shorter;
  }
  return null;
}

/**
 * The Land implied by the authority's own name — the only method that reads no
 * page context at all, and therefore the only one that still works when the
 * caller has nothing but the extracted field.
 */
export function cityLand(authorityText: string): { land: Bundesland; evidence: string } | null {
  // Split on ` - ` only: that is how the label separates the department, and
  // splitting on a bare hyphen would destroy `Köln-Süd`.
  const head = normaliseAuthority(authorityText).split(' - ')[0]!.trim();
  if (head === '') return null;
  return lookupCity(head) ?? lookupCity(stripPrefix(head));
}

/** Postcodes inside the window, mapped through the prefix table. */
export function plzLands(windowText: string): { land: Bundesland; evidence: string }[] {
  const hits: { land: Bundesland; evidence: string }[] = [];
  for (const match of windowText.matchAll(POSTCODE)) {
    const code = match[1]!;
    const land = PLZ_PREFIX_TO_LAND[code.slice(0, 2)];
    if (land !== undefined) hits.push({ land, evidence: code });
  }
  return hits;
}

/**
 * The lines around the sender's own name.
 *
 * Anchoring on the authority string is what makes this layout-independent: the
 * geography next to an authority's name is that authority's geography, wherever
 * on the page the name happens to sit. Anchoring on the *top* of the page would
 * be a bet on one letter template, and reading the whole page would read the
 * recipient's address, which is routinely in another Land.
 */
export function senderWindow(pageText: string, authorityText: string): string | null {
  const lines = pageText.split(/\r?\n/);
  const full = normaliseAuthority(authorityText);
  const head = full.split(' - ')[0]!.trim();
  const needles = [...new Set([full, head])].filter((needle) => needle !== '');

  for (const needle of needles) {
    const index = lines.findIndex((line) => normaliseAuthority(line).includes(needle));
    if (index === -1) continue;
    return lines
      .slice(Math.max(0, index - WINDOW_LINES_ABOVE), index + WINDOW_LINES_BELOW + 1)
      .join('\n');
  }
  return null;
}

function describeMethod(method: LandMethod, evidence: string): string {
  switch (method) {
    case 'registry':
      return `registry row "${evidence}"`;
    case 'explicit_land':
      return `"${evidence}" named next to the letterhead`;
    case 'city':
      return `the place name "${evidence}" in the authority's own name`;
    case 'plz':
      return `postcode ${evidence} next to the letterhead`;
  }
}

/**
 * `LandSource` for a cascade winner — read before `evidence` is overwritten
 * with `describeMethod`'s prose, since `city`/`plz` need the raw matched key
 * (a `CITY_TO_LAND`/`QUALIFIED_ENTRIES` name, or a postcode) to check against
 * `UNVERIFIED_ENTRIES`, not the formatted sentence.
 */
function sourceFor(method: LandMethod, rawEvidence: string): LandSource {
  switch (method) {
    case 'registry':
      return 'registry';
    case 'explicit_land':
      return 'official_name';
    case 'city':
    case 'plz':
      return UNVERIFIED_ENTRIES.has(rawEvidence) ? 'curated' : 'verified_table';
  }
}

/**
 * The cascade. Registry first and outright; otherwise the three inferring
 * methods run independently and must agree.
 */
export function resolveLand(authorityText: string | null, pageText: string | null): LandOutcome {
  const printed = (authorityText ?? '').trim();
  if (printed === '') {
    return {
      land: null,
      reason:
        'no issuing authority was extracted, so the Bundesland is unknown and public holidays ' +
        'cannot be resolved',
    };
  }

  const authority = resolveAuthority(printed);
  if (authority !== undefined) {
    return {
      land: authority.bundesland,
      method: 'registry',
      authority,
      evidence: describeMethod('registry', authority.name),
      source: 'registry',
    };
  }

  const window = pageText === null ? null : senderWindow(pageText, printed);

  // Pushed in descending order of trust, so the winner is `contributions[0]`.
  const contributions: { method: LandMethod; land: Bundesland; evidence: string }[] = [];

  const named = window === null ? [] : matchLandNames(window);
  if (distinctLands(named).length === 1) {
    contributions.push({ method: 'explicit_land', ...named[0]! });
  }

  const city = cityLand(printed);
  if (city !== null) contributions.push({ method: 'city', ...city });

  const postcodes = window === null ? [] : plzLands(window);
  if (distinctLands(postcodes).length === 1) {
    contributions.push({ method: 'plz', ...postcodes[0]! });
  }

  const lands = distinctLands(contributions);

  if (lands.length === 0) {
    const tried = [
      "the place named in the authority's own name",
      ...(window === null
        ? ['(the letterhead could not be located on the page, so no page context was read)']
        : ['an explicit Bundesland near the letterhead', 'a postcode near the letterhead']),
    ];
    return {
      land: null,
      reason:
        `the issuing authority "${printed}" is not in the registry, and no Bundesland could be ` +
        `resolved from ${tried.join(', ')} — so its public holidays cannot be resolved`,
    };
  }

  if (lands.length > 1) {
    return {
      land: null,
      reason:
        `the text around "${printed}" points at more than one Bundesland ` +
        `(${contributions.map((c) => `${c.land} from ${describeMethod(c.method, c.evidence)}`).join('; ')}), ` +
        'so the Bundesland is ambiguous and is not guessed',
    };
  }

  const best = contributions[0]!;
  return {
    land: best.land,
    method: best.method,
    evidence: describeMethod(best.method, best.evidence),
    source: sourceFor(best.method, best.evidence),
  };
}
