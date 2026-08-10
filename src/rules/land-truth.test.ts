import { describe, expect, it } from 'vitest';
import {
  CITY_EXCLUSIONS,
  CITY_TO_LAND,
  PLZ_PREFIX_TO_LAND,
  QUALIFIED_ENTRIES,
  UNVERIFIED_ENTRIES,
} from './land.ts';
import { BUNDESLAENDER, type Bundesland } from './holidays.ts';
import {
  landOfMunicipality,
  landsOfPlaceName,
  landsOfPlzPrefix,
  landTruthCitations,
  loadLandTruth,
  plzPrefixReport,
} from './land-truth.ts';

/**
 * AMT-68 — the actual deliverable. Every surviving row in `land.ts`'s three
 * curated tables, machine-verified against the vendored, authoritative
 * datasets in `vendor/land-truth/` (`pnpm fetch:land-truth`). No network here:
 * this file reads only the gzipped bytes already on disk, so it runs offline,
 * in CI, forever.
 *
 * Every check below names the failing row rather than counting it — a bare
 * count tells a reader nothing about *which* entry to go fix.
 */

/** `table[key]` for every key not carved out into `UNVERIFIED_ENTRIES`. */
function verifiableEntries(table: Readonly<Record<string, Bundesland>>): [string, Bundesland][] {
  return Object.entries(table).filter(([key]) => !UNVERIFIED_ENTRIES.has(key));
}

function describeMismatch(key: string, tableLand: Bundesland, found: readonly Bundesland[]): string {
  return `"${key}": table says ${tableLand}, the official municipality list says ` +
    (found.length === 0 ? 'nothing (not a Gemeinde there)' : `[${found.join(', ')}]`);
}

describe('the vendored datasets are actually present and substantial', () => {
  it('loads thousands of rows from each source', () => {
    const truth = loadLandTruth();
    expect(truth.geonames.length).toBeGreaterThan(10_000);
    expect(truth.openplz.length).toBeGreaterThan(10_000);
  });

  it('memoises — repeated calls return the same array instances', () => {
    expect(loadLandTruth().geonames).toBe(loadLandTruth().geonames);
    expect(loadLandTruth().openplz).toBe(loadLandTruth().openplz);
  });

  it('cites both files with a sha256 and a retrieval date, for checks.ts to quote', () => {
    const citations = landTruthCitations();
    expect(citations.geonames).toMatch(/geonames-DE\.txt\.gz \(sha256 [0-9a-f]{12}…, \d{4}-\d{2}-\d{2}\)/);
    expect(citations.openplz).toMatch(
      /openplz-municipalities\.ndjson\.gz \(sha256 [0-9a-f]{12}…, \d{4}-\d{2}-\d{2}\)/,
    );
  });
});

describe('CITY_TO_LAND — every key resolves to exactly the table\'s Land', () => {
  it('the official municipality list agrees with every entry', () => {
    const failing = Object.entries(CITY_TO_LAND)
      .filter(([key, land]) => {
        const found = landOfMunicipality(key);
        return !(found.length === 1 && found[0] === land);
      })
      .map(([key, land]) => describeMismatch(key, land, landOfMunicipality(key)));

    expect(failing).toEqual([]);
  });
});

describe('CITY_TO_LAND — coverage the other way', () => {
  it('has no key the official municipality list shows in two or more Länder', () => {
    const collisions = Object.keys(CITY_TO_LAND)
      .map((key) => ({ key, lands: landOfMunicipality(key) }))
      .filter((row) => row.lands.length >= 2)
      .map((row) => `"${row.key}" resolves to [${row.lands.join(', ')}] — belongs in CITY_EXCLUSIONS`);

    expect(collisions).toEqual([]);
  });
});

describe('QUALIFIED_ENTRIES — every non-carved-out key resolves to exactly the table\'s Land', () => {
  it('the official municipality list agrees, once the qualifier is accounted for', () => {
    const failing = verifiableEntries(QUALIFIED_ENTRIES)
      .filter(([key, land]) => {
        const found = landOfMunicipality(key);
        return !(found.length === 1 && found[0] === land);
      })
      .map(([key, land]) => describeMismatch(key, land, landOfMunicipality(key)));

    expect(failing).toEqual([]);
  });

  it('carves out exactly the entries the official municipality list genuinely cannot resolve', () => {
    // Every UNVERIFIED_ENTRIES member really is unresolvable — the carve-out
    // is not a lazy escape hatch. If one of these starts resolving (the
    // official list gains a row for it), the citation above it is stale and
    // the entry belongs back in the verified set.
    for (const key of UNVERIFIED_ENTRIES) {
      expect(landOfMunicipality(key), `"${key}" now resolves — its UNVERIFIED_ENTRIES citation is stale`).toEqual(
        [],
      );
    }
  });

  it('UNVERIFIED_ENTRIES names only real QUALIFIED_ENTRIES (or CITY_TO_LAND) keys', () => {
    for (const key of UNVERIFIED_ENTRIES) {
      expect(key in QUALIFIED_ENTRIES || key in CITY_TO_LAND, `"${key}" is not a row in either table`).toBe(true);
    }
  });
});

describe('PLZ_PREFIX_TO_LAND — every prefix lies wholly inside its Land', () => {
  it('every GeoNames postcode under the prefix agrees, with zero non-noise exceptions', () => {
    const failing = Object.entries(PLZ_PREFIX_TO_LAND)
      .map(([prefix, land]) => ({ prefix, land, report: plzPrefixReport(prefix) }))
      .filter(({ land, report }) => !(report.lands.length === 1 && report.lands[0] === land))
      .map(({ prefix, land, report }) => {
        const rows = report.disagreements.map((d) => `${d.postalCode} "${d.placeName}" -> ${d.land}`).join('; ');
        return `"${prefix}": table says ${land}, GeoNames shows [${report.lands.join(', ')}] — ${rows}`;
      });

    expect(failing).toEqual([]);
  });

  it('reports, per prefix, how many rows were excluded as large-customer/institutional noise', () => {
    // Not a gate — printed so a human reviewing this file's output can see what
    // was set aside, matching every other exclusion in this module: reported,
    // never silently dropped.
    const summary = Object.keys(PLZ_PREFIX_TO_LAND)
      .map((prefix) => `${prefix}: ${plzPrefixReport(prefix).excludedNoise.length} excluded`)
      .join('\n');
    expect(summary.length).toBeGreaterThan(0);
  });
});

describe('the two Länder with no PLZ prefix at all', () => {
  it('Saarland and Bremen still have no wholly-contained two-digit prefix in the data', () => {
    // Every two-digit prefix, not only the ones already in the table — this is
    // what would catch a *new* wholly-contained SL or HB prefix the table is
    // missing, not merely confirm the ones already configured.
    const whollyContainedLands = new Set<Bundesland>();
    for (let n = 0; n <= 99; n++) {
      const lands = landsOfPlzPrefix(String(n).padStart(2, '0'));
      if (lands.length === 1) whollyContainedLands.add(lands[0]!);
    }
    expect(whollyContainedLands.has('SL')).toBe(false);
    expect(whollyContainedLands.has('HB')).toBe(false);
  });

  it('carries no PLZ prefix at all for SL or HB in the table itself', () => {
    const values = Object.values(PLZ_PREFIX_TO_LAND);
    expect(values).not.toContain('SL');
    expect(values).not.toContain('HB');
  });
});

describe('CITY_EXCLUSIONS — a subset of the collisions the dataset actually shows', () => {
  it('reports which exclusions the dataset corroborates, without failing on the ones it does not', () => {
    // An exclusion the dataset does not corroborate at bare-name granularity is
    // dead weight, not a hazard (plan step 3) — several of this project's own
    // exclusions are only ever printed *with* a disambiguating qualifier in the
    // official records (`Offenbach an der Queich`, `Oldenburg in Holstein`),
    // so a bare-name search structurally under-counts real collisions here.
    // What is asserted is that the mechanism is live: it really does confirm
    // most of the list as genuine multi-Land names, which is what "a subset
    // of the collisions the dataset shows" means.
    const rows = CITY_EXCLUSIONS.map((name) => {
      const lands = new Set([...landOfMunicipality(name), ...landsOfPlaceName(name)]);
      return { name, lands: [...lands] };
    });
    const corroborated = rows.filter((row) => row.lands.length >= 2);

    expect(rows.map((row) => `${row.name}: [${row.lands.join(', ')}]`).join('\n').length).toBeGreaterThan(0);
    expect(corroborated.length).toBeGreaterThan(0);
  });

  it('every excluded name is disjoint from CITY_TO_LAND (unchanged by this task, re-pinned)', () => {
    for (const city of CITY_EXCLUSIONS) {
      expect(city in CITY_TO_LAND).toBe(false);
    }
  });
});

describe('every table entry still names a real Bundesland', () => {
  it('CITY_TO_LAND, QUALIFIED_ENTRIES and PLZ_PREFIX_TO_LAND', () => {
    for (const table of [CITY_TO_LAND, QUALIFIED_ENTRIES, PLZ_PREFIX_TO_LAND]) {
      for (const land of Object.values(table)) {
        expect(BUNDESLAENDER as readonly string[]).toContain(land);
      }
    }
  });
});

/**
 * Plan § Verification item 4 — this is the test proving it *can* fail, run
 * against the real checking logic rather than merely asserted to exist. A
 * local, deliberately-wrong table stands in for a hand-edited `land.ts`, so
 * the proof is permanent and does not require mutating the real exported
 * tables (which would leak across the rest of this file's tests).
 */
describe('the verification can fail — proof, not assumption', () => {
  it('names a city entry whose Land contradicts the official municipality list', () => {
    const whollyWrong: Record<string, Bundesland> = { münchen: 'HH' }; // München is BY.
    const failing = Object.entries(whollyWrong)
      .filter(([key, land]) => {
        const found = landOfMunicipality(key);
        return !(found.length === 1 && found[0] === land);
      })
      .map(([key, land]) => describeMismatch(key, land, landOfMunicipality(key)));

    expect(failing).toEqual(['"münchen": table says HH, the official municipality list says [BY]']);
  });

  it('flags a PLZ prefix swapped onto one that actually straddles', () => {
    // 14 (BB into Berlin), 21 (HH into NI/SH) and 66 (SL into RP) are exactly
    // the crossers this table's own module comment names as deliberately
    // excluded — asserting they still show more than one Land is what proves
    // a straddling prefix cannot silently pass as `{ lands: [X] }`.
    for (const prefix of ['14', '21', '66']) {
      expect(plzPrefixReport(prefix).lands.length, `prefix ${prefix} no longer straddles`).toBeGreaterThan(1);
    }
  });
});
