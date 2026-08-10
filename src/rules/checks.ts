import { z } from 'zod';
import type { ExtractedFields } from '../contracts/fields.ts';
import type { DeadlineDerivation } from './deadline.ts';
import { resolveLand, type LandOutcome } from './land.ts';
import { landTruthCitations } from './land-truth.ts';
import { checkAktenzeichen } from './format.ts';
import { checkBescheidDate } from './plausibility.ts';

/**
 * The rule checks — F7 spec rule 3.
 *
 * Each check appends `{name, passed, reason}` and **no check writes a blended
 * value**. That separation is the artefact's argument: a caseworker seeing
 * `needs_review` should be able to read which rule fired, not a score.
 *
 * `severity` is carried alongside so the rules signal can distinguish "one soft
 * check grumbled" from "the Aktenzeichen is malformed". It never merges into
 * `reason`, and it is never a second opinion about whether the check passed.
 *
 * Three tiers, decreasing in weight: `hard` failures cap the rules signal at
 * `hard_failure_ceiling` (F7 spec rule 4); `soft` failures count against the
 * pass/total ratio without capping it; `informational` checks are excluded
 * from that ratio entirely, pass or fail — they report on something the rules
 * signal was never meant to grade. N3 (AMT-52): `authority_known` is the first
 * of these, because whether the sender's identity happened to be in a
 * twelve-row registry is not evidence about the notice's correctness.
 */

export const CheckSchema = z.object({
  name: z.string().min(1),
  passed: z.boolean(),
  /** Never empty, passing or failing — an unexplained hold is a shrug. */
  reason: z.string().min(1),
  severity: z.enum(['hard', 'soft', 'informational']),
});

export type Check = z.infer<typeof CheckSchema>;

export interface CheckInput {
  fields: ExtractedFields | null;
  deadline: DeadlineDerivation;
  now?: Date;
  /**
   * The Bundesland outcome the deadline engine used. Passed in so the two never
   * disagree; absent, this module resolves from the authority string alone.
   */
  land?: LandOutcome;
  /**
   * Which OCR path produced the page text.
   *
   * Load-bearing for `values_supported_by_page`, and **required** rather than
   * optional on purpose: a default would be a security decision made by
   * forgetting. A PDF's text layer is written by whoever made the PDF, and
   * pdfjs returns text drawn invisibly (`3 Tr`, white-on-white, outside the
   * CropBox) identically to text a human can read — so "the value appears in
   * the page text" is corroboration only when the text came from pixels. Making
   * every caller state the provenance means the compiler asks the question.
   */
  ocrSource: 'text_layer' | 'tesseract' | 'vlm' | 'none';
}

export function runChecks(input: CheckInput): Check[] {
  const checks: Check[] = [];
  const fields = input.fields;

  if (fields === null) {
    checks.push({
      name: 'fields_extracted',
      passed: false,
      reason: 'no fields were extracted, so no field-level rule could be applied',
      severity: 'hard',
    });
    checks.push({
      name: 'deadline_resolved',
      passed: false,
      reason: input.deadline.unresolved_reason ?? 'no deadline was derived',
      severity: 'hard',
    });
    return checks;
  }

  checks.push({
    name: 'fields_extracted',
    passed: true,
    reason: 'all three fields were returned by the extractor',
    severity: 'hard',
  });

  const authorityValue = fields.issuing_authority.value;
  const land = input.land ?? resolveLand(authorityValue === '' ? null : authorityValue, null);
  /** Set only where the registry answered — identity, not merely geography. */
  const registered = land.land === null ? undefined : land.authority;

  /**
   * N3 (AMT-52): **informational** — R3 first made this `soft`, but a soft
   * failure still counts against the pass/total ratio, and that ratio is what
   * emptied three columns of the sweep table for every unregistered authority
   * (finding N3). Not being in a twelve-row registry is not
   * evidence that a notice is wrong — Germany has ~500 Finanzämter and ~11,000
   * Gemeinden. It is evidence that nobody confirmed the sender's identity,
   * which is worth reporting in `reason` and not worth any weight in the rules
   * signal, hard or soft. `land_source_verified` below is what now carries the
   * actual trust question — whether the *Land* the deadline arithmetic
   * consumed came from a source anyone has checked — and it is that check,
   * not this one, that a wrong answer here would actually cost.
   */
  checks.push({
    name: 'authority_known',
    passed: registered !== undefined,
    reason:
      registered !== undefined
        ? `issuing authority resolves to ${registered.name} (${registered.bundesland})`
        : land.land !== null
          ? `issuing authority "${authorityValue}" is not in the registry; its Bundesland ` +
            `${land.land} was inferred from ${land.evidence}`
          : land.reason,
    severity: 'informational',
  });

  /**
   * Emitted only where a format is positively known — which today means the
   * registry answered. Aktenzeichen are not standardised: Steuernummer length
   * and grouping vary by Land, and municipal Kassenzeichen vary by municipality.
   * "Not checkable" is not a failure, and emitting a soft failure here would
   * double-penalise a registry miss that `authority_known` already reports.
   *
   * Precedent: the `fields === null` path above already emits only the checks
   * that apply.
   *
   * N4 (AMT-53): the registered case had the opposite problem — every one of
   * the twelve rows carries exactly one template, so a real notice whose
   * grouping simply differs from the single template on file used to hard-fail
   * exactly like genuine corruption, capping the rules signal at
   * `hard_failure_ceiling` for the authorities the registry knows best. `format`
   * now carries which kind of mismatch it found (`FormatCheckResult.severity`):
   * a length mismatch is the value having a different shape than the one
   * template on file — unverified grouping, not evidence of a wrong value — and
   * stays `soft`; a same-length character mismatch is what OCR damage looks
   * like and stays `hard`, same as before.
   */
  if (registered !== undefined) {
    const format = checkAktenzeichen(fields.aktenzeichen.value, registered);
    checks.push({
      name: 'aktenzeichen_format',
      passed: format.passed,
      reason: format.reason,
      severity: format.severity,
    });
  }

  /**
   * N2, hard — unlike `authority_known` above, this is not about whether we
   * know *who* sent the notice; it is about whether the *Land* the deadline
   * arithmetic just consumed came from a source anyone has checked.
   * `registry` is a 12-row table this project maintains directly, and
   * `explicit_land` matches one of the sixteen official Bundesland names
   * verbatim — nothing to curate, nothing to get wrong. `city` and `plz` read
   * `CITY_TO_LAND` / `QUALIFIED_ENTRIES` / `PLZ_PREFIX_TO_LAND`
   * (`src/rules/land.ts`) — AMT-68 machine-verified every surviving row in
   * those tables against the authoritative datasets vendored in
   * `vendor/land-truth/` (`src/rules/land-truth.ts`, `land-truth.test.ts`
   * re-runs the check offline on every `pnpm test`), so a `city`/`plz` row is
   * now trusted exactly as far as `land.source` says: `verified_table` when
   * the vendored data confirms the row, `curated` for the small,
   * individually-cited set in `UNVERIFIED_ENTRIES` the data cannot settle (a
   * Landkreis or a Stadtteil, not a Gemeinde). A wrong row is a wrong Land,
   * and a wrong Land is a wrong Frist, so a `curated` resolution still caps
   * the rules signal the same way any other hard failure does — an
   * unverified inferred Land cannot auto-approve.
   */
  if (land.land !== null) {
    const verified = land.source !== 'curated';
    const citation =
      land.method === 'city'
        ? landTruthCitations().openplz
        : land.method === 'plz'
          ? landTruthCitations().geonames
          : null;
    checks.push({
      name: 'land_source_verified',
      passed: verified,
      reason: verified
        ? citation === null
          ? `Bundesland ${land.land} came from ${land.evidence}`
          : `Bundesland ${land.land} came from ${land.evidence}, verified against ${citation}`
        : `Bundesland ${land.land} came from ${land.evidence} — that table has not been ` +
          'verified against an authoritative source, and the statutory deadline was derived ' +
          'using this Land',
      severity: 'hard',
    });
  }

  const plausible = checkBescheidDate(fields.bescheid_date.value, input.now);
  checks.push({
    name: 'bescheid_date_plausible',
    passed: plausible.passed,
    reason: plausible.reason,
    severity: 'hard',
  });

  // `soft` only when the text was recovered from pixels. From a text layer the
  // check cannot distinguish a value a reader can see from one drawn invisibly
  // for the parser's benefit, so it must not contribute evidence it has not
  // earned — a hostile notice could otherwise show one authority and date and
  // carry a second, self-consistent pair in invisible text, passing this check
  // on the way to auto-approving a wrong Frist. Informational is weightless in
  // `computeSignals`, so the score stops counting it either way.
  // Both recognition engines qualify: the test is whether the text came out of
  // *pixels*, where a value no reader can see cannot survive, not which engine
  // did the reading. `vlm` joins `tesseract` here for that reason and not
  // because the newer component deserves the benefit of the doubt.
  const supportIsCorroboration = input.ocrSource === 'tesseract' || input.ocrSource === 'vlm';
  checks.push({
    name: 'values_supported_by_page',
    passed: Object.values(fields).every((field) => field.source_span !== null),
    reason: supportIsCorroboration
      ? describeSupport(fields)
      : `${describeSupport(fields)} — from the PDF's own text layer, which the document ` +
        'controls and which can carry text no reader can see, so this is not corroboration',
    severity: supportIsCorroboration ? 'soft' : 'informational',
  });

  checks.push({
    name: 'deadline_resolved',
    passed: input.deadline.status === 'resolved',
    reason:
      input.deadline.status === 'resolved'
        ? `deadline ${input.deadline.deadline_end} derived under ${input.deadline.rule_applied}`
        : (input.deadline.unresolved_reason ?? 'the deadline could not be derived'),
    severity: 'hard',
  });

  return checks;
}

function describeSupport(fields: ExtractedFields): string {
  const unsupported = Object.entries(fields)
    .filter(([, field]) => field.source_span === null)
    .map(([name]) => name);
  return unsupported.length === 0
    ? 'every value was located in the page text'
    : `not located in the page text: ${unsupported.join(', ')}`;
}

export function failedChecks(checks: readonly Check[]): Check[] {
  return checks.filter((check) => !check.passed);
}

export function hasHardFailure(checks: readonly Check[]): boolean {
  return checks.some((check) => !check.passed && check.severity === 'hard');
}
