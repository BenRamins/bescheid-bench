import { z } from 'zod';
import type { ExtractedFields } from '../contracts/fields.ts';
import { hasHardFailure, type Check } from '../rules/checks.ts';
import { confidenceConfig } from './config.ts';

/**
 * The three separable signals — F7 spec rule 4, and run-1 decision 5.
 *
 * Each is computed **independently** from a different layer of the pipeline, and
 * none of them is allowed to see the others. That is the whole argument: a
 * caseworker looking at a held document should be able to say *which* layer
 * failed — the scan, the model's answer, or the rules — rather than reading one
 * number and shrugging.
 *
 * - `ocr`    — how well the page was read. From the adapter.
 * - `schema` — how well the model's answer was supported. From the extractor.
 * - `rules`  — how the derived values stood up to the statute. From `checks[]`.
 */

/**
 * The sub-signals the `rules` score decomposes into — R4.T1.
 *
 * The problem this fixes: `rules = 0.30` on twenty held documents meant, in
 * every one of those cases, "this authority is not in a twelve-row lookup
 * table". That is a fine check and a bad confidence signal, and a sceptical
 * reader finds it in about four minutes. The number was right for the wrong
 * reason, and nothing on the surface said which reason.
 *
 * Each group answers a different question, and a caseworker reading a held
 * document should be able to tell them apart at a glance:
 *
 * - `format`        — is the Aktenzeichen shaped like an Aktenzeichen?
 * - `registry`      — do we recognise the sender, and is the Land table
 *                     verified? Both are lookups against tables *this repo*
 *                     maintains, which is exactly why they deserve their own
 *                     name: a miss says something about our coverage, not about
 *                     the document.
 * - `plausibility`  — is the Bescheiddatum a date a real notice could carry?
 * - `support`       — does the page actually carry the values the model
 *                     returned?
 * - `completeness`  — did extraction and the deadline derivation produce
 *                     anything at all? The structural floor.
 */
export const SUB_SIGNAL_NAMES = [
  'format',
  'registry',
  'plausibility',
  'support',
  'completeness',
] as const;
export type SubSignalName = (typeof SUB_SIGNAL_NAMES)[number];

export const SubSignalSchema = z.object({
  /**
   * Share of this group's scored checks that passed, or `null` when the group
   * has no applicable check on this document.
   *
   * `null` rather than 1: "nothing to check" and "everything checked passed"
   * are different facts, and a group that scores 1 for being empty would let an
   * absent check look like a passing one.
   */
  value: z.number().min(0).max(1).nullable(),
  /** Every check in this group that ran. */
  checks: z.array(z.string()),
  /** The ones that failed, named. This is what a queue line quotes. */
  failing: z.array(z.string()),
});
export type SubSignal = z.infer<typeof SubSignalSchema>;

export const RulesSignalSchema = z.object({
  /**
   * The `rules` signal itself — unchanged in meaning and in arithmetic.
   *
   * R4.T1 is explicit that the combiner's semantics do not change:
   * `document_confidence` is still the minimum over `{ocr, schema, rules}`, and
   * this is still the `rules` term of that minimum. What changed is that the
   * number now travels with the evidence for it.
   */
  value: z.number().min(0).max(1),
  format: SubSignalSchema,
  registry: SubSignalSchema,
  plausibility: SubSignalSchema,
  support: SubSignalSchema,
  completeness: SubSignalSchema,
});
export type RulesSignal = z.infer<typeof RulesSignalSchema>;

export const SignalsSchema = z.object({
  /**
   * `null` when the engine reports no confidence at all — R9a.T3.
   *
   * Only the OCR signal can be unavailable, because only the OCR layer has an
   * engine that declines to answer. `schema` and `rules` are computed here from
   * things this repo owns, so there is never a question of whether they exist.
   */
  ocr: z.number().min(0).max(1).nullable(),
  schema: z.number().min(0).max(1),
  rules: RulesSignalSchema,
});

export type Signals = z.infer<typeof SignalsSchema>;

/** Which sub-signal each check belongs to — the one mapping, R4.T1. */
export const CHECK_GROUPS: Record<string, SubSignalName> = {
  aktenzeichen_format: 'format',
  authority_known: 'registry',
  land_source_verified: 'registry',
  bescheid_date_plausible: 'plausibility',
  values_supported_by_page: 'support',
  fields_extracted: 'completeness',
  deadline_resolved: 'completeness',
};

/** The group a check belongs to. Unmapped names land in `completeness` rather than vanishing. */
export function groupOf(checkName: string): SubSignalName {
  return CHECK_GROUPS[checkName] ?? 'completeness';
}

const clamp = (value: number): number =>
  !Number.isFinite(value) ? 0 : Math.min(1, Math.max(0, value));

/**
 * How well the page was read. Zero when it could not be opened at all, `null`
 * when the engine reports no confidence.
 *
 * A failure outranks absence: a file that could not be opened *was* measured,
 * and the measurement is that nothing was read.
 */
export function ocrSignal(ocrConfidence: number | null, failed: boolean): number | null {
  if (failed) return 0;
  return ocrConfidence === null ? null : clamp(ocrConfidence);
}

/**
 * The document's OCR confidence once the per-field engines are taken into
 * account — V3.T2.
 *
 * The selective second opinion can source one field from an engine that reports
 * no confidence while the other two come from tesseract. There is then no honest
 * single number for "how well was this document read": part of it was measured
 * and part of it was not.
 *
 * **Absence wins.** One unmeasured field makes the document unmeasured, exactly
 * as `mean` in `src/ocr/regions.ts` propagates a null line confidence to its
 * region. The alternatives are both inventions — averaging over the fields that
 * happen to carry a number reports a figure that does not cover the document,
 * and substituting a constant is a number with no measurement behind it.
 *
 * The consequence is deliberate and is the answer to "does the fallback let
 * documents through": it cannot. A document the second opinion touched has
 * `signals.ocr === null`, the gate treats an unavailable signal as un-gateable,
 * and it is held. The fallback buys recall and pays in review load.
 */
export function ocrConfidenceForFields(
  documentConfidence: number | null,
  fields: ExtractedFields | null,
): number | null {
  if (fields === null) return documentConfidence;
  const perField = Object.values(fields).map((field) => field.ocr_confidence);
  // `undefined` is a field written before V3, which carried no per-field
  // confidence at all — it defers to the document's, rather than claiming the
  // document was unmeasured.
  if (perField.some((value) => value === null)) return null;
  return documentConfidence;
}

/**
 * How well the answer was supported. The mean of the three field confidences,
 * each of which already carries whether the page backs the value up, discounted
 * when the model needed a repair retry to produce valid JSON at all.
 */
export function schemaSignal(fields: ExtractedFields | null, repaired: boolean): number {
  if (fields === null) return 0;
  const values = Object.values(fields);
  const mean = values.reduce((sum, field) => sum + field.confidence, 0) / values.length;
  return clamp(mean * (repaired ? confidenceConfig().repair_penalty : 1));
}

/**
 * How the values stood up to the statute. The share of *scored* checks that
 * passed, capped when any *hard* check failed — without the cap, a document
 * failing one of six checks would score 0.83 and sail through a 0.85 gate, and
 * a malformed Aktenzeichen is not an 83%-good document.
 *
 * `informational` checks (N3, AMT-52) are excluded from the ratio entirely,
 * pass or fail — `authority_known` reports on the sender's identity, not on
 * whether the notice is correct, and a check that never moves the signal
 * either way cannot silently cost it 20 points just by existing.
 */
export function rulesSignal(checks: readonly Check[]): number {
  if (checks.length === 0) return 0;
  const scored = checks.filter((check) => check.severity !== 'informational');
  if (scored.length === 0) return 0;
  const passed = scored.filter((check) => check.passed).length / scored.length;
  return clamp(hasHardFailure(checks) ? Math.min(passed, confidenceConfig().hard_failure_ceiling) : passed);
}

/**
 * One sub-signal — R4.T1.
 *
 * Scored on the same rule as `rulesSignal`: the share of this group's
 * *non-informational* checks that passed. `informational` checks still appear in
 * `checks` and in `failing`, because a caseworker wants to see that
 * `authority_known` failed even though it does not move the score — that is the
 * whole point of naming the sub-check rather than a number.
 */
export function subSignal(checks: readonly Check[], group: SubSignalName): SubSignal {
  const mine = checks.filter((check) => groupOf(check.name) === group);
  const scored = mine.filter((check) => check.severity !== 'informational');
  return {
    value: scored.length === 0 ? null : scored.filter((c) => c.passed).length / scored.length,
    checks: mine.map((check) => check.name),
    failing: mine.filter((check) => !check.passed).map((check) => check.name),
  };
}

/**
 * The `rules` signal, decomposed.
 *
 * `value` is computed exactly as before — over *all* the checks, not as some
 * combination of the sub-signals. That is deliberate: recomputing it from the
 * groups would silently reweight it by how many checks each group happens to
 * contain, which is a change to the gate dressed up as a refactor. The
 * sub-signals explain the number; they do not produce it.
 */
export function rulesBreakdown(checks: readonly Check[]): RulesSignal {
  return {
    value: rulesSignal(checks),
    format: subSignal(checks, 'format'),
    registry: subSignal(checks, 'registry'),
    plausibility: subSignal(checks, 'plausibility'),
    support: subSignal(checks, 'support'),
    completeness: subSignal(checks, 'completeness'),
  };
}

/**
 * A rules signal carrying a score and no check detail.
 *
 * The pipeline always builds this from `rulesBreakdown(checks)`, where the
 * sub-signals are derived from the checks that actually ran. This is for callers
 * that genuinely have a score and no checks behind it — a fixture, a
 * reconstructed row — and it is explicit that the sub-signals are *empty* rather
 * than inventing plausible ones. An empty sub-signal reads as "not scored"
 * everywhere it is rendered, which is the truth about a number with no evidence
 * attached.
 */
export function rulesScoreOnly(value: number): RulesSignal {
  const empty: SubSignal = { value: null, checks: [], failing: [] };
  return {
    value,
    format: empty,
    registry: empty,
    plausibility: empty,
    support: empty,
    completeness: empty,
  };
}

/**
 * The sub-check that dominated a hold, named — R4.T2.
 *
 * "Dominated" is the lowest-scoring group that actually has a failing check, and
 * ties break in `SUB_SIGNAL_NAMES` order so the answer is stable across runs.
 * `null` only when nothing failed at all.
 */
export function dominantSubCheck(
  rules: RulesSignal,
): { group: SubSignalName; check: string } | null {
  const failing = SUB_SIGNAL_NAMES.map((group) => ({ group, sub: rules[group] })).filter(
    (entry) => entry.sub.failing.length > 0,
  );
  if (failing.length === 0) return null;
  const lowest = Math.min(...failing.map((entry) => entry.sub.value ?? 0));
  const winner = failing.find((entry) => (entry.sub.value ?? 0) === lowest) ?? failing[0]!;
  return { group: winner.group, check: winner.sub.failing[0]! };
}

export interface SignalInput {
  ocrConfidence: number | null;
  ocrFailed: boolean;
  fields: ExtractedFields | null;
  repaired: boolean;
  checks: readonly Check[];
}

export function computeSignals(input: SignalInput): Signals {
  return {
    ocr: ocrSignal(input.ocrConfidence, input.ocrFailed),
    schema: schemaSignal(input.fields, input.repaired),
    rules: rulesBreakdown(input.checks),
  };
}

export type SignalName = keyof Signals;

/**
 * A top-level signal's number, whatever shape it is stored in.
 *
 * `rules` became an object in R4 so the sub-signals could travel with it; every
 * consumer that only wants the number goes through here rather than reaching
 * into the shape, so a future fourth signal changes one function.
 */
export function signalValue(signals: Signals, name: SignalName): number | null {
  const raw = signals[name];
  return typeof raw === 'object' && raw !== null ? raw.value : raw;
}

/** Canonical order — the display and tie-listing order. Never `Object.keys(signals)`. */
export const SIGNAL_NAMES = ['ocr', 'schema', 'rules'] as const satisfies readonly SignalName[];

export interface LowestSignals {
  /** Every signal at the minimum, in `SIGNAL_NAMES` order. Never empty. */
  readonly names: readonly [SignalName, ...SignalName[]];
  readonly value: number;
}

/**
 * The signals that were never measured, in `SIGNAL_NAMES` order — R9a.T3.
 *
 * A document with one of these is held whatever the others say. Kept separate
 * from `lowestSignals` on purpose: "this scan scored badly" and "nobody scored
 * this scan" are different sentences for a caseworker, and collapsing them is
 * how an unmeasured document comes to look like a measured bad one.
 */
export function unavailableSignals(signals: Signals): SignalName[] {
  return SIGNAL_NAMES.filter((name) => signalValue(signals, name) === null);
}

/**
 * The signal(s) holding a document back, named — every one at the minimum, not
 * just the first found. Iterates `SIGNAL_NAMES`, not `Object.entries(signals)`:
 * results round-trip through JSON on disk, and object key order is not a
 * property either round trip is allowed to depend on.
 *
 * Unavailable signals are skipped here rather than sorted to the bottom. They
 * have no value to be lowest *at*; `unavailableSignals` is what names them.
 */
export function lowestSignals(signals: Signals): LowestSignals {
  const measured = SIGNAL_NAMES.filter((name) => signalValue(signals, name) !== null);
  const value = Math.min(...measured.map((name) => signalValue(signals, name) as number));
  const names = measured.filter((name) => signalValue(signals, name) === value);
  // Non-empty: `schema` and `rules` are never null, so `measured` never is either.
  return { names: names as [SignalName, ...SignalName[]], value };
}

function joinSignalNames(names: readonly [SignalName, ...SignalName[]]): string {
  const [first, ...rest] = names;
  const last = rest.pop();
  if (last === undefined) return first;
  return `${[first, ...rest].join(', ')} and ${last}`;
}

/** The one copy of the wording — `lowest signal ocr at 0.30` / `lowest signals ocr and rules at 0.30`. */
export function lowestSignalPhrase(lowest: LowestSignals): string {
  const word = lowest.names.length === 1 ? 'signal' : 'signals';
  return `lowest ${word} ${joinSignalNames(lowest.names)} at ${lowest.value.toFixed(2)}`;
}
