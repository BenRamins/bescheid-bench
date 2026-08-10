import { describe, expect, it } from 'vitest';
import { CheckSchema, hasHardFailure, runChecks } from './checks.ts';
import { EARLIEST_PLAUSIBLE, MAX_DAYS_IN_FUTURE, checkBescheidDate } from './plausibility.ts';
import { deriveDeadline } from './deadline.ts';
import { resolveLand } from './land.ts';
import { computeSignals } from '../confidence/signals.ts';
import { gate } from '../gate/gate.ts';
import type { ExtractedFields } from '../contracts/fields.ts';

/** F7 spec rules 2 and 3. */

const NOW = new Date('2026-07-29T00:00:00.000Z');

function fieldsOf(overrides: Partial<Record<keyof ExtractedFields, string>> = {}): ExtractedFields {
  const make = (value: string) => ({
    value,
    confidence: value === '' ? 0 : 0.99,
    source_span: value === '' ? null : { start: 0, end: value.length },
  });
  return {
    issuing_authority: make(overrides.issuing_authority ?? 'Finanzamt München'),
    aktenzeichen: make(overrides.aktenzeichen ?? '068/297/43699'),
    bescheid_date: make(overrides.bescheid_date ?? '2025-04-23'),
  };
}

describe('plausibility bounds', () => {
  it('accepts a date inside the range', () => {
    expect(checkBescheidDate('2025-04-23', NOW).passed).toBe(true);
    expect(checkBescheidDate('2025-04-23', NOW).flag).toBeNull();
  });

  it('flags a date before the plausibility floor', () => {
    const dayBefore = '2014-12-31';
    expect(dayBefore < EARLIEST_PLAUSIBLE).toBe(true);
    const result = checkBescheidDate(dayBefore, NOW);
    expect(result.passed).toBe(false);
    expect(result.flag).toBe('implausible_date');
    expect(result.reason).toContain(EARLIEST_PLAUSIBLE);
  });

  it('accepts the boundary date itself', () => {
    expect(checkBescheidDate(EARLIEST_PLAUSIBLE, NOW).passed).toBe(true);
  });

  it('flags a date more than 30 days in the future', () => {
    const result = checkBescheidDate('2026-09-30', NOW);
    expect(result.passed).toBe(false);
    expect(result.flag).toBe('implausible_date');
    expect(result.reason).toContain(String(MAX_DAYS_IN_FUTURE));
  });

  it('accepts a date just inside the future bound', () => {
    expect(checkBescheidDate('2026-08-28', NOW).passed).toBe(true);
    expect(checkBescheidDate('2026-08-29', NOW).passed).toBe(false);
  });

  it('flags an empty or unparseable value rather than ignoring it', () => {
    expect(checkBescheidDate('', NOW).flag).toBe('implausible_date');
    expect(checkBescheidDate('irgendwann', NOW).flag).toBe('implausible_date');
  });
});

describe('the checks[] contract', () => {
  const deadline = deriveDeadline({
    doctype: 'grundsteuer_messbetrag',
    bescheid_date: '2025-04-23',
    authority: 'Finanzamt München',
  });

  it('gives every check a name, a passed flag and a non-empty reason', () => {
    const checks = runChecks({ fields: fieldsOf(), deadline, now: NOW, ocrSource: 'tesseract' });
    expect(checks.length).toBeGreaterThan(0);
    for (const check of checks) {
      expect(CheckSchema.safeParse(check).success).toBe(true);
      expect(check.reason).not.toBe('');
    }
  });

  it('explains itself when a check passes, not only when it fails', () => {
    const checks = runChecks({ fields: fieldsOf(), deadline, now: NOW, ocrSource: 'tesseract' });
    expect(checks.every((check) => check.passed)).toBe(true);
    expect(checks.every((check) => check.reason.length > 10)).toBe(true);
  });

  it('gives each check a distinct name', () => {
    const checks = runChecks({ fields: fieldsOf(), deadline, now: NOW, ocrSource: 'tesseract' });
    expect(new Set(checks.map((c) => c.name)).size).toBe(checks.length);
  });

  it('fails the format check on an O-for-0 Aktenzeichen and says where', () => {
    const checks = runChecks({
      fields: fieldsOf({ aktenzeichen: '068/297/4369O' }),
      deadline,
      now: NOW,
      ocrSource: 'tesseract',
    });
    const format = checks.find((c) => c.name === 'aktenzeichen_format')!;
    expect(format.passed).toBe(false);
    expect(format.reason).toContain('position 13');
    expect(hasHardFailure(checks)).toBe(true);
  });

  /**
   * Replaces the pre-R2/R3 block, which pinned the behaviour this feature
   * exists to change: an unregistered authority used to fail `authority_known`
   * *hard* and drag a not-checkable Aktenzeichen format down with it, capping
   * the rules signal at 0.30 for any of Germany's ~11,000 Gemeinden that is not
   * one of twelve. A spec change, not a relaxation — what holds the document is
   * now the Land nobody could determine, which is the thing that would actually
   * make the deadline wrong.
   *
   * `authority_known` itself moved on again under N3 (AMT-52): soft →
   * informational, so it no longer dilutes the rules-signal ratio either.
   */
  it('reports an undeterminable Bundesland informationally, and holds on the deadline instead', () => {
    const unresolved = deriveDeadline({
      doctype: 'grundsteuer_messbetrag',
      bescheid_date: '2025-04-23',
      authority: 'Behörde für Irgendwas',
    });
    const checks = runChecks({
      fields: fieldsOf({ issuing_authority: 'Behörde für Irgendwas' }),
      deadline: unresolved,
      now: NOW,
      ocrSource: 'tesseract',
    });

    const authority = checks.find((c) => c.name === 'authority_known')!;
    expect(authority.passed).toBe(false);
    expect(authority.severity).toBe('informational');
    expect(authority.reason).toContain('Bundesland');

    const deadline_resolved = checks.find((c) => c.name === 'deadline_resolved')!;
    expect(deadline_resolved.passed).toBe(false);
    expect(deadline_resolved.severity).toBe('hard');
    expect(hasHardFailure(checks)).toBe(true);

    // No registry row means no known Aktenzeichen format. "Not checkable" is not
    // a failure, so the check is not emitted at all.
    expect(checks.find((c) => c.name === 'aktenzeichen_format')).toBeUndefined();
  });

  it('records a soft failure when a value is not located in the page text', () => {
    const fields = fieldsOf();
    fields.aktenzeichen.source_span = null;
    const checks = runChecks({ fields, deadline, now: NOW, ocrSource: 'tesseract' });
    const support = checks.find((c) => c.name === 'values_supported_by_page')!;
    expect(support.passed).toBe(false);
    expect(support.severity).toBe('soft');
    expect(support.reason).toContain('aktenzeichen');
  });

  // A PDF's text layer is written by whoever made the PDF, and pdfjs returns
  // invisible text (3 Tr, white-on-white, off-CropBox) identically to text a
  // reader can see. So "the value is present in the page text" is corroboration
  // when it came from pixels and merely an echo when it came from the text
  // layer — the check must not price the two the same.
  it('does not credit page support when the text came from the PDF layer rather than pixels', () => {
    const fields = fieldsOf();
    const fromPixels = runChecks({ fields, deadline, now: NOW, ocrSource: 'tesseract' }).find(
      (c) => c.name === 'values_supported_by_page',
    )!;
    const fromLayer = runChecks({ fields, deadline, now: NOW, ocrSource: 'text_layer' }).find(
      (c) => c.name === 'values_supported_by_page',
    )!;

    // Same finding either way — the values *are* located in the text.
    expect(fromPixels.passed).toBe(true);
    expect(fromLayer.passed).toBe(true);

    // Different weight. `informational` is filtered out of the rules ratio
    // entirely, so a document cannot buy confidence with evidence it authored.
    expect(fromPixels.severity).toBe('soft');
    expect(fromLayer.severity).toBe('informational');
    expect(fromLayer.reason).toContain('text layer');
  });

  it('prices the text-layer downgrade into the rules signal', () => {
    const fields = fieldsOf();
    const signalsFor = (ocrSource: 'text_layer' | 'tesseract') =>
      computeSignals({
        ocrConfidence: 0.98,
        ocrFailed: false,
        fields,
        repaired: false,
        checks: runChecks({ fields, deadline, now: NOW, ocrSource }),
      });

    // The downgrade removes a passing check from the denominator rather than
    // failing it, so the ratio is over fewer checks — not a penalty, an
    // abstention. Asserted as a relationship rather than a literal so the pin
    // survives a future check being added.
    expect(signalsFor('text_layer').rules.value).toBeLessThanOrEqual(
      signalsFor('tesseract').rules.value,
    );
  });

  it('still produces named checks for a document with no fields at all', () => {
    const none = deriveDeadline({
      doctype: 'unknown',
      bescheid_date: null,
      authority: null,
    });
    const checks = runChecks({ fields: null, deadline: none, now: NOW, ocrSource: 'tesseract' });
    expect(checks).toHaveLength(2);
    for (const check of checks) {
      expect(check.passed).toBe(false);
      expect(check.reason).not.toBe('');
    }
  });

  it('never blends its findings into a value', () => {
    const checks = runChecks({ fields: fieldsOf(), deadline, now: NOW, ocrSource: 'tesseract' });
    for (const check of checks) {
      expect(Object.keys(check).sort()).toEqual(['name', 'passed', 'reason', 'severity']);
      expect(typeof check.passed).toBe('boolean');
    }
  });
});

/**
 * The scenarios R2/R3/N2/AMT-68 turn on, each priced through to a gate
 * decision.
 *
 * The arithmetic is the argument. A registry hit is unchanged. `explicit_land`
 * reads none of the curated tables — it matches one of the sixteen official
 * Land names verbatim — so it is trusted the same way, and still lands
 * *between* the thresholds, which is what makes the sweep mean something on a
 * real corpus. `city` and `plz` used to read hand-curated tables N2 flagged as
 * unverified and held everywhere, same as the two ways of being genuinely
 * wrong; AMT-68 machine-verified every surviving row in `CITY_TO_LAND` /
 * `QUALIFIED_ENTRIES` / `PLZ_PREFIX_TO_LAND` against `vendor/land-truth/`, so
 * a `city`/`plz` resolution through a verified row now lands exactly where
 * `explicit_land` does — a `curated` resolution (`UNVERIFIED_ENTRIES`, the
 * handful of rows the vendored data cannot settle) is what still gets held.
 */
describe('what an inferred Bundesland costs, priced to the gate', () => {
  const THRESHOLDS = [0.5, 0.7, 0.85, 0.95, 0.99];

  function priceScenario(authority: string, aktenzeichen: string, pageText: string | null = null) {
    const fields = fieldsOf({ issuing_authority: authority, aktenzeichen });
    const land = resolveLand(authority, pageText);
    const deadline = deriveDeadline({
      doctype: 'grundsteuer_messbetrag',
      bescheid_date: '2025-04-23',
      authority,
      land,
    });
    const checks = runChecks({ fields, deadline, land, now: NOW, ocrSource: 'tesseract' });
    const signals = computeSignals({
      ocrConfidence: 0.98,
      ocrFailed: false,
      fields,
      repaired: false,
      checks,
    });
    return {
      deadline,
      checks,
      signals,
      land,
      decisions: THRESHOLDS.map(
        (threshold) =>
          gate({
            signals,
            checks,
            deadlineStatus: deadline.status,
            deadlineUnresolvedReason: deadline.unresolved_reason,
            threshold,
          }).gate_decision,
      ),
    };
  }

  it('leaves a registry-clean document exactly where it was', () => {
    const priced = priceScenario('Finanzamt München', '068/297/43699');
    expect(priced.checks).toHaveLength(7);
    expect(priced.checks.every((check) => check.passed)).toBe(true);
    expect(priced.signals.rules.value).toBeCloseTo(1);
    expect(priced.decisions).toEqual(['auto', 'auto', 'auto', 'auto', 'needs_review']);
  });

  it('reaches auto for a city-inferred Land once its table row is machine-verified (AMT-68)', () => {
    const priced = priceScenario('Finanzamt Hamburg-Nord', '22/815/04711');

    expect(priced.deadline.status).toBe('resolved');
    expect(priced.deadline.bundesland).toBe('HH');
    if (priced.land.land !== null) {
      expect(priced.land.method).toBe('city');
      expect(priced.land.source).toBe('verified_table');
    }
    // Six, not seven: no registry row, so no known Aktenzeichen format to
    // check. `land_source_verified` now passes — "hamburg" is machine-verified
    // against `vendor/land-truth/` — so only the informational
    // `authority_known` is left failing.
    expect(priced.checks).toHaveLength(6);
    expect(priced.checks.filter((check) => !check.passed).map((check) => check.name)).toEqual([
      'authority_known',
    ]);
    expect(hasHardFailure(priced.checks)).toBe(false);
    expect(priced.signals.rules.value).toBeCloseTo(1);
    expect(priced.decisions).toEqual(['auto', 'auto', 'auto', 'auto', 'needs_review']);
  });

  it('still holds a city-inferred Land the vendored data cannot settle — a district, not a Gemeinde', () => {
    const priced = priceScenario('Landkreis Harburg', '068/297/43699');

    expect(priced.deadline.status).toBe('resolved');
    expect(priced.deadline.bundesland).toBe('NI');
    if (priced.land.land !== null) {
      expect(priced.land.method).toBe('city');
      expect(priced.land.source).toBe('curated');
    }
    const landCheck = priced.checks.find((check) => check.name === 'land_source_verified')!;
    expect(landCheck.passed).toBe(false);
    expect(hasHardFailure(priced.checks)).toBe(true);
    expect(priced.signals.rules.value).toBeCloseTo(0.3);
    expect(priced.decisions.every((decision) => decision === 'needs_review')).toBe(true);
  });

  it('trusts an explicit Land name near the letterhead the same as the registry', () => {
    const pageWithExplicitLand = [
      'Finanzamt Musterstadt',
      'Landesamt für Steuern, Freistaat Thüringen',
      '',
      'Bescheiddatum: 2025-04-23',
      'Aktenzeichen: 068/297/43699',
    ].join('\n');
    const priced = priceScenario('Finanzamt Musterstadt', '068/297/43699', pageWithExplicitLand);

    expect(priced.deadline.status).toBe('resolved');
    if (priced.land.land !== null) expect(priced.land.method).toBe('explicit_land');
    const landCheck = priced.checks.find((check) => check.name === 'land_source_verified')!;
    expect(landCheck.passed).toBe(true);

    // N3 (AMT-52): `authority_known` is now informational, so the one soft
    // failure left here (an unregistered name) no longer dilutes the ratio —
    // this scenario now lands on *exactly* the registry-clean row, not merely
    // "between the thresholds" the way it did when authority_known was soft.
    expect(priced.signals.rules.value).toBeCloseTo(1);
    expect(priced.decisions).toEqual(['auto', 'auto', 'auto', 'auto', 'needs_review']);
  });

  it('reaches auto for a postcode-inferred Land too, once its table row is machine-verified (AMT-68)', () => {
    const pageWithPostcode = [
      'Behörde Musterstadt',
      'Musterweg 1, 20095 Musterstadt',
      '',
      'Bescheiddatum: 2025-04-23',
      'Aktenzeichen: 068/297/43699',
    ].join('\n');
    const priced = priceScenario('Behörde Musterstadt', '068/297/43699', pageWithPostcode);

    expect(priced.deadline.status).toBe('resolved');
    expect(priced.deadline.bundesland).toBe('HH');
    if (priced.land.land !== null) {
      expect(priced.land.method).toBe('plz');
      expect(priced.land.source).toBe('verified_table');
    }
    // Every surviving PLZ_PREFIX_TO_LAND prefix is fully verified — AMT-68
    // deleted rather than carved out the four that turned out to straddle a
    // border (06, 12, 48, 55), so there is no `plz`-method `curated` case
    // left to demonstrate, unlike `city`'s Landkreis/Stadtteil residue above.
    const landCheck = priced.checks.find((check) => check.name === 'land_source_verified')!;
    expect(landCheck.passed).toBe(true);
    expect(hasHardFailure(priced.checks)).toBe(false);
    expect(priced.decisions).toEqual(['auto', 'auto', 'auto', 'auto', 'needs_review']);
  });

  it('holds an undeterminable Land at every threshold, as it always did', () => {
    const priced = priceScenario('Behörde für Irgendwas', '068/297/43699');
    expect(priced.deadline.status).toBe('unresolved');
    expect(priced.signals.rules.value).toBeCloseTo(0.3);
    expect(priced.decisions.every((decision) => decision === 'needs_review')).toBe(true);
  });

  // N4 (AMT-53): a same-length, wrong-character Aktenzeichen is what real OCR
  // damage looks like, and stays hard — unaffected by the split below.
  it('still holds a registry document with a malformed Aktenzeichen everywhere', () => {
    const priced = priceScenario('Finanzamt München', '068/297/4369O');
    expect(hasHardFailure(priced.checks)).toBe(true);
    expect(priced.signals.rules.value).toBeCloseTo(0.3);
    expect(priced.decisions.every((decision) => decision === 'needs_review')).toBe(true);
  });

  // N4 (AMT-53): being one of the twelve registered authorities used to be
  // worse than being outside the registry — every one of the twelve rows
  // carries exactly one Aktenzeichen template, so a real notice whose grouping
  // simply differs from it hard-failed exactly like the corrupted case above,
  // capping the rules signal at 0.30 for the authorities the registry knows
  // best. A length mismatch is now soft: the value has a different shape than
  // the one template on file, which is an unverified assumption about
  // grouping, not evidence the value is wrong.
  it('no longer hard-fails a registered authority whose real Aktenzeichen grouping differs from the template on file', () => {
    const priced = priceScenario('Finanzamt München', '22/815/04711');
    const format = priced.checks.find((check) => check.name === 'aktenzeichen_format')!;
    expect(format.passed).toBe(false);
    expect(format.severity).toBe('soft');
    expect(hasHardFailure(priced.checks)).toBe(false);
    expect(priced.signals.rules.value).toBeCloseTo(5 / 6);
    expect(priced.decisions).toEqual(['auto', 'auto', 'needs_review', 'needs_review', 'needs_review']);
  });

  it('accepts the real Aktenzeichen formats that used to be hard failures', () => {
    const real: [string, string][] = [
      ['Finanzamt Hamburg-Nord', '22/815/04711'],
      ['Finanzamt Regensburg', '9143/512/00815'],
      ['Stadt Bonn', 'GB-2024-0471'],
    ];
    for (const [authority, aktenzeichen] of real) {
      const priced = priceScenario(authority, aktenzeichen);
      expect(`${aktenzeichen}: ${priced.deadline.status}`).toBe(`${aktenzeichen}: resolved`);
      // No registry row for any of these, so no known Aktenzeichen format to
      // check against — "not checkable" is still not a failure. (They are
      // held anyway, on `land_source_verified`: N2, exercised above.)
      expect(priced.checks.find((check) => check.name === 'aktenzeichen_format')).toBeUndefined();
    }
  });
});
