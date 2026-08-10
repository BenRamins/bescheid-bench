import { describe, expect, it } from 'vitest';
import { deriveDeadline } from './deadline.ts';
import { expectedDeadline } from '../synth/expected-deadline.ts';
import { readManifest } from '../corpus/manifest.ts';
import { labelsById, readLabels } from '../golden/labels.ts';
import { resolveLand } from './land.ts';
import { addDays } from './dates.ts';
import { BUNDESLAENDER, type Bundesland } from './holidays.ts';

/**
 * F6.S2.T3 — every clean-tier document must resolve a deadline matching its
 * synthetic `expected_deadline`, at ≥0.95.
 *
 * This is a **differential test**, not a tautology. `src/synth/expected-deadline.ts`
 * computes the label's deadline as a flat loop written straight from the
 * statute; `src/rules/deadline.ts` computes the pipeline's with a numbered
 * `steps[]` trace and a branch table. What genuinely differs is the shape of the
 * roll-forward loop, the branch/provision dispatch and the trace.
 *
 * **What it cannot catch**, stated precisely, because an earlier version of this
 * comment claimed the two shared "only the holiday table, which is data" — and
 * that overstatement is how the duplicated fiction constant survived review.
 * Both sides import `addDays`, `addMonthsBgb` and `isWeekend` from
 * `../rules/dates.ts` and `isPublicHoliday` from `../rules/holidays.ts`.
 * `addMonthsBgb` is not data: it *is* the § 188 Abs. 2/3 BGB month-end
 * reasoning, the trickiest arithmetic in the project. So a bug in the day/month
 * arithmetic, the holiday table, or the service-fiction constant moves both
 * sides identically and this test still reports 100% agreement.
 *
 * Those are covered elsewhere: `dates.test.ts` pins the month arithmetic,
 * `holidays.test.ts` the table, and `service-fiction.test.ts` the constant.
 */

const labels = labelsById(readLabels());
const manifest = readManifest();

interface Compared {
  docId: string;
  expected: string | null;
  actual: string | null;
  agrees: boolean;
  /**
   * False when there is nothing to compare — no fields at all (adversarial),
   * or the label says `deadline_unlabelled` rather than giving a value. A row
   * that cannot be compared must not count toward the agreement rate in
   * either direction; counting it as vacuously "agreed" would let a corpus
   * with nothing labelled yet score 100%.
   */
  scored: boolean;
}

function compareTier(tier: string): Compared[] {
  return manifest.documents
    .filter((row) => row.tier === tier)
    .map((row) => {
      const label = labels.get(row.doc_id);
      if (label?.fields == null || label.deadline_unlabelled === true) {
        return { docId: row.doc_id, expected: null, actual: null, agrees: true, scored: false };
      }
      const derived = deriveDeadline({
        doctype: label.doctype,
        bescheid_date: label.fields.bescheid_date,
        authority: label.fields.issuing_authority,
      });
      return {
        docId: row.doc_id,
        expected: label.expected_deadline,
        actual: derived.deadline_end,
        agrees: derived.deadline_end === label.expected_deadline,
        scored: true,
      };
    });
}

describe('the engine against the generator, over the clean tier', () => {
  it('agrees on at least 95% of documents', () => {
    const scored = compareTier('clean').filter((row) => row.scored);
    const agreed = scored.filter((row) => row.agrees);
    const rate = agreed.length / scored.length;

    process.stdout.write(
      `\n[deadline] clean tier: ${agreed.length}/${scored.length} agree (${(rate * 100).toFixed(1)}%)` +
        (agreed.length === scored.length
          ? '\n'
          : ` — disagreements: ${scored
              .filter((r) => !r.agrees)
              .map((r) => `${r.docId} expected ${r.expected} got ${r.actual}`)
              .join('; ')}\n`),
    );

    expect(scored.length).toBeGreaterThanOrEqual(24);
    expect(rate).toBeGreaterThanOrEqual(0.95);
  });

  it('resolves every clean-tier document rather than refusing any of them', () => {
    for (const row of compareTier('clean')) {
      expect(row.actual).not.toBeNull();
    }
  });

  it('agrees on the degraded tier too, where the label is the same notice', () => {
    const scored = compareTier('degraded').filter((row) => row.scored);
    const rate = scored.filter((row) => row.agrees).length / scored.length;
    process.stdout.write(`[deadline] degraded tier labels: ${(rate * 100).toFixed(1)}% agree\n`);
    expect(rate).toBeGreaterThanOrEqual(0.95);
  });
});

describe('the two implementations across the whole calendar', () => {
  it('agree for every Bundesland over a full year of Bescheiddaten', () => {
    const disagreements: string[] = [];

    for (const land of BUNDESLAENDER) {
      for (let day = 0; day < 365; day++) {
        const date = addDays('2025-01-01', day);
        const generator = expectedDeadline(date, land);
        // Drive the engine through an authority that sits in this Land, where
        // one exists; otherwise the comparison is of the shared arithmetic only.
        const viaAuthority = engineForLand(land, date);
        if (viaAuthority === null) {
          disagreements.push(`${land} ${date}: the engine refused to derive at all`);
        } else if (viaAuthority !== generator) {
          disagreements.push(`${land} ${date}: generator ${generator}, engine ${viaAuthority}`);
        }
      }
    }

    expect(disagreements.slice(0, 5)).toEqual([]);
  });

  it('drives all sixteen Länder through the engine rather than eight', () => {
    for (const land of BUNDESLAENDER) {
      const outcome = resolveLand(AUTHORITY_FOR_LAND[land], null);
      expect(`${land}: ${outcome.land}`).toBe(`${land}: ${land}`);
      expect(`${land}: ${engineForLand(land, '2025-03-04')}`).not.toBe(`${land}: null`);
    }
  });
});

/**
 * The invariance guarantee for run 1's numbers.
 *
 * The generator emits only registry authorities, so every label must still
 * resolve through the registry path — byte-identical steps, byte-identical
 * checks, byte-identical metrics. If this ever fails, the cascade has started
 * answering for a document the registry used to answer for, and every number in
 * `README.md` and the run log needs recomputing before it can be trusted.
 */
describe('the synthetic corpus never reaches the inferring cascade', () => {
  it('resolves every label through the registry', () => {
    const labelled = [...labels.values()].filter((label) => label.fields !== null);
    expect(labelled.length).toBeGreaterThanOrEqual(48);

    for (const label of labelled) {
      const outcome = resolveLand(label.fields!.issuing_authority, null);
      expect(`${label.doc_id}: ${outcome.land === null ? 'unresolved' : outcome.method}`).toBe(
        `${label.doc_id}: registry`,
      );
    }
  });
});

/**
 * One real authority per Bundesland.
 *
 * Eight are registry rows. The other eight are real authorities the registry has
 * never heard of, resolved through the cascade in `src/rules/land.ts` — R2.
 * Before that cascade existed this helper returned `null` for those eight, and
 * the differential above silently compared nothing at all for half the country:
 * the loop ran 365 times per Land and asserted on an empty list.
 */
export const AUTHORITY_FOR_LAND: Readonly<Record<Bundesland, string>> = {
  BW: 'Finanzamt Stuttgart II',
  BY: 'Finanzamt München',
  BE: 'Finanzamt Berlin-Mitte',
  BB: 'Landeshauptstadt Potsdam',
  HB: 'Stadt Bremerhaven',
  HH: 'Finanzamt Hamburg-Nord',
  HE: 'Stadt Wiesbaden',
  MV: 'Hansestadt Rostock',
  NI: 'Finanzamt Hannover-Nord',
  NW: 'Finanzamt Köln-Süd',
  RP: 'Stadt Mainz',
  SL: 'Stadt Saarbrücken',
  SN: 'Finanzamt Dresden-Nord',
  ST: 'Stadt Magdeburg',
  SH: 'Stadt Kiel',
  TH: 'Stadt Erfurt',
};

/** Derive through the engine using the authority that sits in `land`. */
function engineForLand(land: Bundesland, bescheidDate: string): string | null {
  const name = AUTHORITY_FOR_LAND[land];
  return deriveDeadline({
    // Both branches produce the same arithmetic and cite different provisions;
    // the comparison above is of the date, so either branch exercises it.
    doctype: /^finanzamt/i.test(name) ? 'grundsteuer_messbetrag' : 'kommunal_gebuehren',
    bescheid_date: bescheidDate,
    authority: name,
  }).deadline_end;
}
