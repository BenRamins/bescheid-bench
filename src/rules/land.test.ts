import { describe, expect, it } from 'vitest';
import { AUTHORITIES } from './authorities.ts';
import { BUNDESLAENDER } from './holidays.ts';
import {
  CITY_EXCLUSIONS,
  CITY_TO_LAND,
  LAND_NAMES,
  PLZ_PREFIX_TO_LAND,
  QUALIFIED_ENTRIES,
  resolveLand,
} from './land.ts';

/**
 * R2 — resolving the Bundesland without resolving the authority's identity.
 *
 * The deadline engine needs one thing from an authority: which Land's public
 * holidays apply. Run 1 got it from a 12-row registry, so any of Germany's ~500
 * Finanzämter and ~11,000 Gemeinden that was not one of the twelve produced
 * `unresolved` — correct by the spec, and useless on a real corpus.
 *
 * The cascade below widens *when* a deadline resolves without widening what may
 * be guessed. Every path is conservative in the same direction: two candidate
 * Länder anywhere is `unresolved`, never an adjudication. The failure mode this
 * whole artefact exists to prevent is a confident wrong deadline, and a wrong
 * Land is a wrong deadline whenever a holiday falls in the shifted window.
 */

/** A minimal letterhead: name, address, then the usual first lines of a notice. */
function letterhead(name: string, address: string, extra: string[] = []): string {
  return [
    name,
    address,
    '',
    'Bescheiddatum: 04.03.2025',
    'Aktenzeichen: 068/297/43699',
    ...extra,
  ].join('\n');
}

describe('the registry still wins outright', () => {
  it('resolves all twelve registered authorities by name', () => {
    for (const authority of AUTHORITIES) {
      const outcome = resolveLand(authority.name, null);
      expect(`${authority.name}: ${outcome.land}`).toBe(`${authority.name}: ${authority.bundesland}`);
      expect(outcome.land === null ? null : outcome.method).toBe('registry');
    }
  });

  it('carries the registry row through, so identity and AZ format survive', () => {
    const outcome = resolveLand('Finanzamt Köln-Süd', null);
    expect(outcome.land).toBe('NW');
    if (outcome.land === null) throw new Error('unreachable');
    expect(outcome.authority?.id).toBe('fa-koeln-sued');
    expect(outcome.authority?.aktenzeichen.template).toBe('###/###/#####');
  });

  it('tolerates the department suffix the label keeps', () => {
    const outcome = resolveLand('Finanzamt Köln-Süd - Abteilung Grundsteuer', null);
    expect(outcome.land).toBe('NW');
    if (outcome.land !== null) expect(outcome.method).toBe('registry');
  });

  it('agrees with its own address: every registry row resolves the same Land from its letterhead', () => {
    for (const authority of AUTHORITIES) {
      // Drive the *inferring* cascade over the registry's own addresses by
      // giving it a name that is deliberately not in the registry.
      const disguised = authority.name.replace(/^(Finanzamt|Stadt|Landeshauptstadt|Hansestadt)/, 'Behörde');
      const outcome = resolveLand(disguised, letterhead(disguised, authority.address));
      if (outcome.land !== null) {
        expect(`${authority.name}: ${outcome.land}`).toBe(`${authority.name}: ${authority.bundesland}`);
      }
    }
  });
});

describe('the measured probe set — real authorities the registry has never heard of', () => {
  const probes: { name: string; land: string }[] = [
    { name: 'Finanzamt Hamburg-Nord', land: 'HH' },
    { name: 'Stadt Bonn', land: 'NW' },
    { name: 'Finanzamt Wuppertal-Barmen', land: 'NW' },
    { name: 'Gemeinde Grünwald', land: 'BY' },
    { name: 'Landkreis Harburg', land: 'NI' },
  ];

  for (const probe of probes) {
    it(`resolves ${probe.name} from its name alone`, () => {
      const outcome = resolveLand(probe.name, null);
      expect(`${probe.name}: ${outcome.land}`).toBe(`${probe.name}: ${probe.land}`);
      if (outcome.land !== null) expect(outcome.method).toBe('city');
    });
  }
});

describe('explicit Land names', () => {
  it('reads a Land named in the sender block', () => {
    const outcome = resolveLand(
      'Finanzamt Musterstadt',
      letterhead('Finanzamt Musterstadt', 'Landesamt für Steuern, Freistaat Thüringen'),
    );
    expect(outcome.land).toBe('TH');
    if (outcome.land !== null) expect(outcome.method).toBe('explicit_land');
  });

  it('never lets a shorter Land name fire inside a longer one', () => {
    for (const [text, land] of [
      ['Behörde Musterstadt, Land Sachsen-Anhalt', 'ST'],
      ['Behörde Musterstadt, Land Niedersachsen', 'NI'],
      ['Behörde Musterstadt, Freistaat Sachsen', 'SN'],
    ] as const) {
      const outcome = resolveLand('Behörde Musterstadt', letterhead('Behörde Musterstadt', text));
      expect(`${text}: ${outcome.land}`).toBe(`${text}: ${land}`);
    }
  });

  it('respects word boundaries rather than matching any substring', () => {
    // "Berliner Straße" is a street in a hundred towns that are not Berlin.
    const outcome = resolveLand(
      'Behörde Musterstadt',
      letterhead('Behörde Musterstadt', 'Berliner Straße 4, Musterstadt'),
    );
    expect(outcome.land).toBe(null);
  });
});

describe('postcodes', () => {
  it('resolves from a two-digit prefix that lies wholly inside one Land', () => {
    const outcome = resolveLand(
      'Behörde Musterstadt',
      letterhead('Behörde Musterstadt', 'Musterweg 1, 20095 Musterstadt'),
    );
    expect(outcome.land).toBe('HH');
    if (outcome.land !== null) expect(outcome.method).toBe('plz');
  });

  it('abstains on a prefix that crosses a Land border', () => {
    for (const plz of ['14109', '21073', '53474', '66849']) {
      const outcome = resolveLand(
        'Behörde Musterstadt',
        letterhead('Behörde Musterstadt', `Musterweg 1, ${plz} Musterstadt`),
      );
      expect(`${plz}: ${outcome.land}`).toBe(`${plz}: null`);
    }
  });

  it('carries no prefix at all for the two Länder that have none', () => {
    const values = Object.values(PLZ_PREFIX_TO_LAND);
    expect(values).not.toContain('SL');
    expect(values).not.toContain('HB');
  });

  it('lists only two-digit prefixes, each naming a real Bundesland', () => {
    for (const [prefix, land] of Object.entries(PLZ_PREFIX_TO_LAND)) {
      expect(prefix).toMatch(/^\d{2}$/);
      expect(BUNDESLAENDER as readonly string[]).toContain(land);
    }
  });
});

describe('the sender window, not the whole page', () => {
  it('ignores a recipient address in another Land', () => {
    const page = [
      'Finanzamt Musterstadt',
      'Musterweg 1, 20095 Musterstadt',
      '',
      'Bescheiddatum: 04.03.2025',
      'Aktenzeichen: 22/815/04711',
      'Bescheid über den Grundsteuermessbetrag',
      '',
      '',
      '',
      'Herrn',
      'Max Mustermann',
      'Rosenstraße 9',
      '80331 München',
    ].join('\n');

    const outcome = resolveLand('Finanzamt Musterstadt', page);
    // The recipient sits in Bavaria. The sender does not.
    expect(outcome.land).toBe('HH');
  });

  it('abstains rather than adjudicating when the window itself names two Länder', () => {
    const page = [
      'Behörde Musterstadt',
      'Musterweg 1, 20095 Musterstadt',
      'Zweigstelle: 80331 München',
    ].join('\n');

    const outcome = resolveLand('Behörde Musterstadt', page);
    expect(outcome.land).toBe(null);
  });

  it('abstains on page-derived methods when the authority is not on the page at all', () => {
    const page = ['Ganz etwas anderes', 'Musterweg 1, 20095 Musterstadt'].join('\n');
    expect(resolveLand('Behörde Anderswo', page).land).toBe(null);
  });
});

describe('conflict is never adjudicated', () => {
  it('reports both Länder and refuses when two methods disagree', () => {
    const page = letterhead('Stadt Bonn', 'Musterweg 1, 20095 Hamburg');
    const outcome = resolveLand('Stadt Bonn', page);
    // `city` says NW, `plz` says HH. Neither wins.
    expect(outcome.land).toBe(null);
    if (outcome.land === null) {
      expect(outcome.reason).toContain('NW');
      expect(outcome.reason).toContain('HH');
      expect(outcome.reason).toContain('Bundesland');
    }
  });
});

describe('the exclusion list', () => {
  it('abstains on every excluded city name', () => {
    for (const city of CITY_EXCLUSIONS) {
      // `Gemeinde`, not `Stadt`: `Stadt Münster` is a registry row, and the
      // registry answers from a row rather than from the name.
      const outcome = resolveLand(`Gemeinde ${city}`, null);
      expect(`${city}: ${outcome.land}`).toBe(`${city}: null`);
    }
  });

  it('still resolves an excluded name that the registry happens to know', () => {
    const outcome = resolveLand('Stadt Münster', null);
    expect(outcome.land).toBe('NW');
    if (outcome.land !== null) expect(outcome.method).toBe('registry');
  });

  it('resolves the qualified form of an excluded name', () => {
    expect(resolveLand('Stadt Frankfurt am Main', null).land).toBe('HE');
    expect(resolveLand('Stadt Frankfurt (Oder)', null).land).toBe('BB');
    expect(resolveLand('Stadt Freiburg im Breisgau', null).land).toBe('BW');
    expect(resolveLand('Landkreis Harburg', null).land).toBe('NI');
  });

  it('keeps the two tables disjoint', () => {
    for (const city of CITY_EXCLUSIONS) {
      expect(`${city} in CITY_TO_LAND: ${city in CITY_TO_LAND}`).toBe(`${city} in CITY_TO_LAND: false`);
    }
  });

  it('names a real Bundesland in every city and qualified entry', () => {
    for (const table of [CITY_TO_LAND, QUALIFIED_ENTRIES]) {
      for (const [key, land] of Object.entries(table)) {
        expect(key).toBe(key.toLocaleLowerCase('de-DE'));
        expect(BUNDESLAENDER as readonly string[]).toContain(land);
      }
    }
  });

  it('covers all sixteen Länder between the name table and the city table', () => {
    const covered = new Set([
      ...LAND_NAMES.map((entry) => entry.land),
      ...Object.values(CITY_TO_LAND),
    ]);
    expect([...BUNDESLAENDER].filter((land) => !covered.has(land))).toEqual([]);
  });
});

describe('refusing to answer', () => {
  it('says so, in the word the rest of the engine reads for', () => {
    const outcome = resolveLand('Behörde für Irgendwas', null);
    expect(outcome.land).toBe(null);
    if (outcome.land === null) expect(outcome.reason).toContain('Bundesland');
  });

  it('handles a null or empty authority without inventing one', () => {
    for (const value of [null, '', '   ']) {
      const outcome = resolveLand(value, null);
      expect(outcome.land).toBe(null);
      if (outcome.land === null) expect(outcome.reason).toContain('Bundesland');
    }
  });

  it('names what it tried, so the reason is actionable', () => {
    const outcome = resolveLand('Behörde für Irgendwas', null);
    if (outcome.land === null) expect(outcome.reason).toContain('Behörde für Irgendwas');
  });
});
