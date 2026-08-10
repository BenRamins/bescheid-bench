import { describe, expect, it } from 'vitest';
import { CheckSchema, failedChecks, runChecks } from './checks.ts';
import { deriveDeadline } from './deadline.ts';
import type { LandOutcome } from './land.ts';
import type { ExtractedFields } from '../contracts/fields.ts';

/**
 * AMT-69 (C4 residual) — direct cover for `src/rules/checks.ts`.
 *
 * `plausibility.test.ts` already exercises `runChecks` in fourteen assertions —
 * the clean seven-check shape, the format failure, the undeterminable-Land
 * scenario, the text-layer/tesseract severity split, and the gate-pricing sweep
 * across registry/explicit_land/city/plz. This file covers only what that one
 * does not reach: `ocrSource: 'none'`, an empty `issuing_authority`, the exact
 * five-check shape for an unregistered-and-undeterminable authority, that a
 * caller-supplied `land` is trusted without being re-checked against the
 * extracted authority, `failedChecks`, and ordering/schema stability.
 *
 * Same `fieldsOf()` shape and frozen `NOW` as `plausibility.test.ts`, kept as a
 * separate copy rather than a shared import — colocated test files in this repo
 * do not import each other. `EARLIEST_PLAUSIBLE`/`MAX_DAYS_IN_FUTURE` do not
 * appear here because none of these scenarios sit near the plausibility bounds;
 * `confidenceConfig()` is memoised at module scope and reads the real
 * `config/confidence.json`, which the fixture env deliberately does not
 * redirect, so a boundary date would need to be asserted against the exported
 * constants rather than a literal if one were added later.
 */

const NOW = new Date('2026-07-29T00:00:00.000Z');
const MUNICH = 'Finanzamt München';

function fieldsOf(overrides: Partial<Record<keyof ExtractedFields, string>> = {}): ExtractedFields {
  const make = (value: string) => ({
    value,
    confidence: value === '' ? 0 : 0.99,
    source_span: value === '' ? null : { start: 0, end: value.length },
  });
  return {
    issuing_authority: make(overrides.issuing_authority ?? MUNICH),
    aktenzeichen: make(overrides.aktenzeichen ?? '068/297/43699'),
    bescheid_date: make(overrides.bescheid_date ?? '2025-04-23'),
  };
}

const MUNICH_DEADLINE = deriveDeadline({
  doctype: 'grundsteuer_messbetrag',
  bescheid_date: '2025-04-23',
  authority: MUNICH,
});

describe('the full seven-check shape', () => {
  it('emits every check in a stable order, and each parses under CheckSchema', () => {
    const checks = runChecks({ fields: fieldsOf(), deadline: MUNICH_DEADLINE, now: NOW, ocrSource: 'tesseract' });

    expect(checks.map((check) => check.name)).toEqual([
      'fields_extracted',
      'authority_known',
      'aktenzeichen_format',
      'land_source_verified',
      'bescheid_date_plausible',
      'values_supported_by_page',
      'deadline_resolved',
    ]);
    for (const check of checks) {
      expect(CheckSchema.safeParse(check).success).toBe(true);
    }
  });
});

describe('ocrSource: none', () => {
  it('scores values_supported_by_page as informational, never soft — only tesseract corroborates (ADR-0002)', () => {
    const checks = runChecks({ fields: fieldsOf(), deadline: MUNICH_DEADLINE, now: NOW, ocrSource: 'none' });
    const support = checks.find((check) => check.name === 'values_supported_by_page')!;

    expect(support.passed).toBe(true);
    expect(support.severity).toBe('informational');
  });
});

describe('an empty issuing_authority', () => {
  it('routes through resolveLand(null, null), and authority_known carries its reason verbatim', () => {
    const deadline = deriveDeadline({
      doctype: 'grundsteuer_messbetrag',
      bescheid_date: '2025-04-23',
      authority: null,
    });
    const checks = runChecks({ fields: fieldsOf({ issuing_authority: '' }), deadline, now: NOW, ocrSource: 'tesseract' });

    const authorityKnown = checks.find((check) => check.name === 'authority_known')!;
    expect(authorityKnown.passed).toBe(false);
    expect(authorityKnown.severity).toBe('informational');
    // AMT-130: pinned to resolveLand(null, null)'s literal string (land.ts)
    // rather than re-derived via a same-call comparison, which had no
    // discriminating power over the string's content (mutation-confirmed).
    expect(authorityKnown.reason).toBe(
      'no issuing authority was extracted, so the Bundesland is unknown and public holidays ' +
        'cannot be resolved',
    );

    expect(checks.find((check) => check.name === 'land_source_verified')).toBeUndefined();
    expect(checks.find((check) => check.name === 'aktenzeichen_format')).toBeUndefined();
  });
});

describe('an unregistered authority with no determinable Land', () => {
  it('emits exactly the five-check shape — no aktenzeichen_format, no land_source_verified', () => {
    const authority = 'Behörde für Irgendwas';
    const deadline = deriveDeadline({ doctype: 'grundsteuer_messbetrag', bescheid_date: '2025-04-23', authority });
    const checks = runChecks({
      fields: fieldsOf({ issuing_authority: authority }),
      deadline,
      now: NOW,
      ocrSource: 'tesseract',
    });

    expect(checks.map((check) => check.name)).toEqual([
      'fields_extracted',
      'authority_known',
      'bescheid_date_plausible',
      'values_supported_by_page',
      'deadline_resolved',
    ]);
    for (const check of checks) {
      expect(CheckSchema.safeParse(check).success).toBe(true);
    }
  });
});

describe('a caller-supplied land that disagrees with the extracted authority', () => {
  it('is trusted unconditionally — runChecks never re-resolves against fields.issuing_authority (checks.ts:89)', () => {
    // Finanzamt München is a registry hit (BY). The land below names a
    // different Land, via a method that never carries an `authority`, so if
    // runChecks re-derived from `fields` instead of trusting the input it would
    // disagree with what this test passes in.
    const conflictingLand: LandOutcome = {
      land: 'SN',
      method: 'plz',
      evidence: '99999 next to the letterhead (test)',
      source: 'curated',
    };
    const checks = runChecks({
      fields: fieldsOf(),
      deadline: MUNICH_DEADLINE,
      land: conflictingLand,
      now: NOW,
      ocrSource: 'tesseract',
    });

    // `registered` comes from `land.authority`, which this conflicting object
    // never sets — so the check reports "not in the registry" for an authority
    // that plainly is one, naming the *passed-in* SN rather than München's BY.
    const authorityKnown = checks.find((check) => check.name === 'authority_known')!;
    expect(authorityKnown.passed).toBe(false);
    expect(authorityKnown.reason).toContain('SN');
    expect(authorityKnown.reason).toContain('not in the registry');

    const landVerified = checks.find((check) => check.name === 'land_source_verified')!;
    expect(landVerified.passed).toBe(false);
    expect(landVerified.reason).toContain('SN');

    expect(checks.find((check) => check.name === 'aktenzeichen_format')).toBeUndefined();
  });
});

describe('failedChecks', () => {
  it('returns exactly the checks that did not pass (checks.ts:227) — zero prior test references, one caller (gate.ts:40)', () => {
    const clean = runChecks({ fields: fieldsOf(), deadline: MUNICH_DEADLINE, now: NOW, ocrSource: 'tesseract' });
    expect(failedChecks(clean)).toEqual([]);

    const withFailure = runChecks({
      fields: fieldsOf({ aktenzeichen: '068/297/4369O' }),
      deadline: MUNICH_DEADLINE,
      now: NOW,
      ocrSource: 'tesseract',
    });
    expect(failedChecks(withFailure)).toEqual(withFailure.filter((check) => !check.passed));
    expect(failedChecks(withFailure).map((check) => check.name)).toEqual(['aktenzeichen_format']);
  });
});

describe('authority_known severity', () => {
  it('is informational unconditionally (N3/AMT-52), whether it passes or fails', () => {
    const passing = runChecks({ fields: fieldsOf(), deadline: MUNICH_DEADLINE, now: NOW, ocrSource: 'tesseract' });
    expect(passing.find((check) => check.name === 'authority_known')!.severity).toBe('informational');

    const unregisteredAuthority = 'Behörde für Irgendwas';
    const failingDeadline = deriveDeadline({
      doctype: 'grundsteuer_messbetrag',
      bescheid_date: '2025-04-23',
      authority: unregisteredAuthority,
    });
    const failing = runChecks({
      fields: fieldsOf({ issuing_authority: unregisteredAuthority }),
      deadline: failingDeadline,
      now: NOW,
      ocrSource: 'tesseract',
    });
    const authorityKnown = failing.find((check) => check.name === 'authority_known')!;
    expect(authorityKnown.passed).toBe(false);
    expect(authorityKnown.severity).toBe('informational');
    // A regression pin, not a new behaviour: making this `hard` again would
    // empty three sweep columns for every authority outside the twelve-row
    // registry — see finding N3 and decision D12.
  });
});
