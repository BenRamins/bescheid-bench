import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { repoRoot } from '../meta/env.ts';
import { normaliseAuthority } from './authorities.ts';
import type { Bundesland } from './holidays.ts';
import { LAND_NAMES } from './land.ts';

/**
 * A reader over the vendored authoritative datasets — AMT-68.
 *
 * Pure: no network, no writes. `pnpm fetch:land-truth` (`scripts/fetch-land-truth.ts`)
 * is what puts the bytes in `vendor/land-truth/`; this module only reads them, so
 * `land-truth.test.ts` can verify `src/rules/land.ts`'s three curated tables
 * offline, in CI, forever.
 *
 * Two sources, on purpose:
 *
 * - **GeoNames** (`geonames-DE.txt.gz`) — ~23k postal-code rows, `admin_name1`
 *   printed in German *or* English inconsistently (`Bayern`/`Bavaria`,
 *   `Sachsen`/`Saxony`, `Land Berlin`/`Berlin`). The bulk source for
 *   `PLZ_PREFIX_TO_LAND`.
 * - **OpenPLZ** (`openplz-municipalities.ndjson.gz`) — ~11k official Gemeinden,
 *   Destatis-derived, one row per municipality with its own `federalState`. The
 *   authority for `CITY_TO_LAND` / `QUALIFIED_ENTRIES`.
 *
 * **GeoNames carries "Großkunden" noise.** Its German postal file mixes genuine
 * place rows with postal codes Deutsche Post issues to one specific large
 * customer or agency — these describe a mailing address, not postal-district
 * geography, and reading them naively turns almost every prefix into an
 * apparent straddle. Measured directly against the vendored file: postcode
 * `20083` (Hamburg's own block) prints `admin_name1: Bavaria` for a single row,
 * "Viridium Customer Service GmbH" — an insurer's back office, not a place.
 * `10875` carries a dozen Mercedes-Benz/Daimler entities across three different
 * Länder at the same five-digit code. A German company name is legally
 * required to carry its Rechtsform (GmbH, AG, KG, OHG, ...), which is what
 * `looksLikeOrganisation` below filters on; the two rows that carry no such
 * suffix (`Bundesverwaltungsamt` at `15227`, `Servicecenter Fahrgastrechte` at
 * `60647`/`60651`/`60652`) were checked individually, live, against OpenPLZ's
 * postcode-level `/de/Localities` lookup on 2026-08-02 — neither postcode
 * resolves to any real settlement there, confirming both are the same kind of
 * non-geographic delivery code, not evidence of a straddle. Every excluded row
 * is still surfaced in `PlzPrefixReport.excludedNoise` rather than silently
 * dropped, so a future re-fetch that introduces a *genuine* new disagreement is
 * still caught — the filter narrows what counts as evidence, it does not widen
 * what counts as agreement.
 *
 * Four two-digit prefixes were found to be real straddles this way and were
 * removed from `PLZ_PREFIX_TO_LAND` during reconciliation (see `land.ts`'s
 * module comment): `06` (Kyffhäuserkreis, ST/TH), `12`
 * (Schönefeld/BER airport, BE/BB), `48` (Grafschaft Bentheim, NW/NI), `55`
 * (Mainz-Kostheim/-Kastel, RP/HE) — in each case a cluster of genuine,
 * independently-verifiable place names disagreed with the table, not a lone
 * company address.
 */

export const LAND_TRUTH_DIR = 'vendor/land-truth';
export const GEONAMES_FILE = 'geonames-DE.txt.gz';
export const OPENPLZ_FILE = 'openplz-municipalities.ndjson.gz';
export const SOURCES_FILE = 'SOURCES.md';

export function landTruthPath(file: string): string {
  return resolve(repoRoot, LAND_TRUTH_DIR, file);
}

export interface GeoNamesRow {
  postalCode: string;
  placeName: string;
  /** Raw `admin_name1` as GeoNames prints it — German or English, inconsistently. */
  adminName1: string;
}

export interface OpenPlzMunicipality {
  key: string;
  /** Raw `name`, which often carries a trailing designation (`", Landeshauptstadt"`, `", St"`, `", M"`). */
  name: string;
  federalStateName: string;
}

export interface LandTruth {
  geonames: readonly GeoNamesRow[];
  openplz: readonly OpenPlzMunicipality[];
}

let cached: LandTruth | undefined;
let cachedCitations: { geonames: string; openplz: string } | undefined;

function readVendoredText(file: string): string {
  const path = landTruthPath(file);
  if (!existsSync(path)) {
    throw new Error(`${path} is missing — run \`pnpm fetch:land-truth\` first`);
  }
  return gunzipSync(readFileSync(path)).toString('utf8');
}

function parseGeonames(text: string): GeoNamesRow[] {
  const rows: GeoNamesRow[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const cols = line.split('\t');
    const postalCode = cols[1];
    const placeName = cols[2];
    const adminName1 = cols[3];
    if (postalCode === undefined || placeName === undefined || adminName1 === undefined) continue;
    rows.push({ postalCode, placeName, adminName1 });
  }
  return rows;
}

interface RawOpenPlzMunicipality {
  key: string;
  name: string;
  federalState: { name: string };
}

function parseOpenPlz(text: string): OpenPlzMunicipality[] {
  const rows: OpenPlzMunicipality[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    const parsed = JSON.parse(line) as RawOpenPlzMunicipality;
    rows.push({ key: parsed.key, name: parsed.name, federalStateName: parsed.federalState.name });
  }
  return rows;
}

/** `<file> (sha256 <12 hex>…, <retrieved date>)`, read from `SOURCES.md` so a re-fetch can never go stale here. */
function readCitation(file: string): string {
  const sourcesPath = landTruthPath(SOURCES_FILE);
  if (!existsSync(sourcesPath)) return `${LAND_TRUTH_DIR}/${file} (SOURCES.md missing)`;
  const text = readFileSync(sourcesPath, 'utf8');
  const section = text.split(/^## /m).find((block) => block.startsWith(file));
  const sha = section?.match(/-\s*sha256:\s*`?([0-9a-f]{64})`?/)?.[1];
  const date = section?.match(/-\s*retrieved:\s*(\S+)/)?.[1];
  return `${LAND_TRUTH_DIR}/${file} (sha256 ${sha?.slice(0, 12) ?? 'unknown'}…, ${date ?? 'date unknown'})`;
}

export function loadLandTruth(): LandTruth {
  cached ??= {
    geonames: parseGeonames(readVendoredText(GEONAMES_FILE)),
    openplz: parseOpenPlz(readVendoredText(OPENPLZ_FILE)),
  };
  return cached;
}

/** Citation strings for `checks.ts`'s `land_source_verified` reason — computed once, alongside the data itself. */
export function landTruthCitations(): { geonames: string; openplz: string } {
  cachedCitations ??= { geonames: readCitation(GEONAMES_FILE), openplz: readCitation(OPENPLZ_FILE) };
  return cachedCitations;
}

const LAND_NAME_TO_BUNDESLAND = new Map(LAND_NAMES.map((entry) => [entry.name, entry.land]));

/**
 * GeoNames prints `admin_name1` in German *or* English. OpenPLZ's
 * `federalState.name` is always the canonical German form already covered by
 * `LAND_NAMES`, so this alias table only needs to carry the English synonyms
 * (plus `Land Berlin`) actually or plausibly seen in the GeoNames extract.
 */
const ADMIN_NAME_ALIASES: Readonly<Record<string, Bundesland>> = {
  'land berlin': 'BE',
  bavaria: 'BY',
  hesse: 'HE',
  'lower saxony': 'NI',
  'mecklenburg-western pomerania': 'MV',
  'north rhine-westphalia': 'NW',
  'rhineland-palatinate': 'RP',
  saxony: 'SN',
  'saxony-anhalt': 'ST',
  thuringia: 'TH',
};

function landOfAdminName(adminName1: string): Bundesland | null {
  const normalised = normaliseAuthority(adminName1);
  return LAND_NAME_TO_BUNDESLAND.get(normalised) ?? ADMIN_NAME_ALIASES[normalised] ?? null;
}

/** `"München, Landeshauptstadt"` → `"münchen"`. OpenPLZ's designation suffix, stripped before comparison. */
function municipalityBaseName(rawName: string): string {
  const comma = rawName.indexOf(',');
  return normaliseAuthority(comma === -1 ? rawName : rawName.slice(0, comma));
}

/**
 * `"Frankfurt (Oder)"` and `"Frankfurt Oder"` name the same place two ways —
 * `QUALIFIED_ENTRIES` carries both spellings for exactly the documents that
 * print either one, but the vendored sources only ever spell it with
 * parentheses. Folding `(`/`)` to spaces before comparison is what lets both
 * of the table's own spellings verify against the one row the data has.
 */
function foldQualifier(value: string): string {
  return value.replace(/[()]/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * A German company name is legally required to carry its Rechtsform. Real
 * German place names — including every hyphenated and multi-word one this
 * project's tables use — never contain one of these as a separate word, so
 * the check is safe in the direction that matters: it can fail to catch a
 * company (leaving a row for a human to look at), it does not exclude a real
 * place.
 */
const ORGANISATION_MARKER = /\b(?:gmbh|mbh|ag|kg|ohg)\b|gesellschaft/i;

/**
 * The two non-corporate outliers found by inspection and confirmed live
 * against OpenPLZ's `/de/Localities?postalCode=` lookup on 2026-08-02 — see
 * this module's header comment.
 */
const KNOWN_NON_GEOGRAPHIC_PLACE_NAMES: ReadonlySet<string> = new Set(
  ['Bundesverwaltungsamt', 'Servicecenter Fahrgastrechte'].map(normaliseAuthority),
);

function isNonGeographicRow(placeName: string): boolean {
  return ORGANISATION_MARKER.test(placeName) || KNOWN_NON_GEOGRAPHIC_PLACE_NAMES.has(normaliseAuthority(placeName));
}

/** Every Bundesland a normalised Gemeinde name occurs in, per OpenPLZ. Length > 1 is a collision. */
export function landOfMunicipality(name: string): Bundesland[] {
  const needle = foldQualifier(normaliseAuthority(name));
  const lands = new Set<Bundesland>();
  for (const row of loadLandTruth().openplz) {
    if (foldQualifier(municipalityBaseName(row.name)) !== needle) continue;
    const land = landOfAdminName(row.federalStateName);
    if (land !== null) lands.add(land);
  }
  return [...lands];
}

/** Every Bundesland a normalised place name occurs as, per GeoNames — corroboration for `landOfMunicipality`. */
export function landsOfPlaceName(name: string): Bundesland[] {
  const needle = foldQualifier(normaliseAuthority(name));
  const lands = new Set<Bundesland>();
  for (const row of loadLandTruth().geonames) {
    if (isNonGeographicRow(row.placeName)) continue;
    if (foldQualifier(normaliseAuthority(row.placeName)) !== needle) continue;
    const land = landOfAdminName(row.adminName1);
    if (land !== null) lands.add(land);
  }
  return [...lands];
}

export interface PlzRow {
  postalCode: string;
  placeName: string;
  land: Bundesland;
}

export interface PlzPrefixReport {
  /** Distinct Länder among geographic rows only. Length === 1 is what makes a prefix admissible. */
  lands: Bundesland[];
  /** Geographic rows that disagree with the prefix's dominant Land — named individually by the test. */
  disagreements: PlzRow[];
  /** Rows excluded as large-customer/institutional noise, printed for review rather than dropped silently. */
  excludedNoise: PlzRow[];
}

/** Every GeoNames row under a two-digit postcode prefix, classified and split from the dominant Land. */
export function plzPrefixReport(prefix: string): PlzPrefixReport {
  const geographic: PlzRow[] = [];
  const excludedNoise: PlzRow[] = [];
  const counts = new Map<Bundesland, number>();

  for (const row of loadLandTruth().geonames) {
    if (!row.postalCode.startsWith(prefix)) continue;
    const land = landOfAdminName(row.adminName1);
    if (land === null) continue;

    const entry: PlzRow = { postalCode: row.postalCode, placeName: row.placeName, land };
    if (isNonGeographicRow(row.placeName)) {
      excludedNoise.push(entry);
      continue;
    }
    geographic.push(entry);
    counts.set(land, (counts.get(land) ?? 0) + 1);
  }

  const lands = [...counts.keys()];
  const dominant =
    lands.length === 0
      ? null
      : [...counts.entries()].sort((a, b) => b[1] - a[1])[0]![0];
  const disagreements = dominant === null ? [] : geographic.filter((row) => row.land !== dominant);

  return { lands, disagreements, excludedNoise };
}

/** `Bundesland[]` view alone — `land.ts`'s module comment and the plan both phrase the check this way. */
export function landsOfPlzPrefix(prefix: string): Bundesland[] {
  return plzPrefixReport(prefix).lands;
}
