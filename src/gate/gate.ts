import { z } from 'zod';
import { combineSignals } from '../confidence/combine.ts';
import {
  dominantSubCheck,
  lowestSignalPhrase,
  lowestSignals,
  unavailableSignals,
  type SignalName,
  type Signals,
} from '../confidence/signals.ts';
import { failedChecks, type Check } from '../rules/checks.ts';
import type { DeadlineStatus } from '../rules/deadline.ts';

/**
 * The gate — F7 spec rules 5 and 6.
 *
 * Below the threshold a document is held with a `gate_reason` naming **every
 * signal tied for lowest, and the failing check**. An `unresolved` deadline
 * forces a hold regardless of any signal value, because a document whose
 * statutory deadline could not be derived is precisely the one nobody should
 * automate.
 *
 * `gate_reason` is never empty, including when a document passes. "Why was this
 * held?" and "why was this let through?" are the same question asked twice.
 */

export const GATE_DECISIONS = ['auto', 'needs_review'] as const;
export type GateDecision = (typeof GATE_DECISIONS)[number];

export const GateSchema = z.object({
  document_confidence: z.number().min(0).max(1),
  gate_decision: z.enum(GATE_DECISIONS),
  gate_reason: z.string().min(1),
  gate_threshold: z.number().min(0).max(1),
});

export type GateOutcome = z.infer<typeof GateSchema>;

export interface GateInput {
  signals: Signals;
  checks: readonly Check[];
  deadlineStatus: DeadlineStatus;
  deadlineUnresolvedReason: string | null;
  threshold: number;
}

/** `ocr and schema` / `ocr`. One copy of the wording. */
function joinNames(names: readonly SignalName[]): string {
  if (names.length === 1) return names[0]!;
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;
}

/**
 * The sub-check that dominated the hold, as a clause — R4.T2.
 *
 * Every held document's reason names one. Before R4 a reason could resolve to
 * `lowest signal rules at 0.30`, which on twenty of twenty-six held documents
 * meant "the sender is not in our lookup table" — a fact about this repo's
 * coverage, phrased as a fact about the document. No line may end on a bare
 * signal name and a number again.
 */
function subCheckClause(signals: Signals): string {
  const dominant = dominantSubCheck(signals.rules);
  if (dominant === null) return 'no rule sub-check failed';
  return `dominated by ${dominant.group} — ${dominant.check}`;
}

function describeFailingChecks(checks: readonly Check[]): string {
  const failed = failedChecks(checks);
  if (failed.length === 0) return 'no check failed';
  const first = failed[0]!;
  const rest = failed.length - 1;
  return `${first.name} (${first.reason})${rest > 0 ? ` and ${rest} further check${rest > 1 ? 's' : ''}` : ''}`;
}

/**
 * The gate rule as a predicate, so the threshold sweep re-applies *this* rule at
 * each threshold rather than a second copy of it that could drift.
 */
export function wouldPass(
  documentConfidence: number,
  deadlineStatus: DeadlineStatus,
  threshold: number,
  /**
   * Signals the engine never reported — R9a.T3. Defaulted to empty so the two
   * engines that *do* report a confidence read exactly as they did before, and
   * so a caller working from a result file has to opt in to the third state
   * rather than forget it exists.
   */
  unavailable: readonly SignalName[] = [],
): boolean {
  if (deadlineStatus === 'unresolved') return false;
  if (unavailable.length > 0) return false;
  return documentConfidence >= threshold;
}

export function gate(input: GateInput): GateOutcome {
  const confidence = combineSignals(input.signals);
  const lowest = lowestSignals(input.signals);
  const unavailable = unavailableSignals(input.signals);

  // Rule 6, absolute: an unresolved deadline overrides the signals entirely.
  if (input.deadlineStatus === 'unresolved') {
    return {
      document_confidence: confidence,
      gate_decision: 'needs_review',
      gate_reason:
        `deadline unresolved — ${input.deadlineUnresolvedReason ?? 'no reason recorded'}; ` +
        `${lowestSignalPhrase(lowest)}, ${subCheckClause(input.signals)}; failing check: ` +
        describeFailingChecks(input.checks),
      gate_threshold: input.threshold,
    };
  }

  // R9a.T3: a signal the engine never reported is *unavailable*, not low. It
  // holds the document on its own terms, with its own sentence — a caseworker
  // reading "the scan scored 0.00" would go looking for a bad scan that is not
  // there, when the truth is that this engine does not score scans at all.
  if (unavailable.length > 0) {
    return {
      document_confidence: confidence,
      gate_decision: 'needs_review',
      gate_reason:
        `signal unavailable — ${joinNames(unavailable)} ` +
        `${unavailable.length === 1 ? 'was' : 'were'} not reported by the engine that ` +
        `produced this document, so it cannot be scored; ${lowestSignalPhrase(lowest)}, ` +
        `${subCheckClause(input.signals)}; failing check: ${describeFailingChecks(input.checks)}`,
      gate_threshold: input.threshold,
    };
  }

  if (!wouldPass(confidence, input.deadlineStatus, input.threshold, unavailable)) {
    return {
      document_confidence: confidence,
      gate_decision: 'needs_review',
      gate_reason:
        `confidence ${confidence.toFixed(2)} is below the threshold ${input.threshold.toFixed(2)}; ` +
        `${lowestSignalPhrase(lowest)}, ${subCheckClause(input.signals)}; failing check: ` +
        describeFailingChecks(input.checks),
      gate_threshold: input.threshold,
    };
  }

  return {
    document_confidence: confidence,
    gate_decision: 'auto',
    gate_reason:
      `confidence ${confidence.toFixed(2)} meets the threshold ${input.threshold.toFixed(2)}; ` +
      `${lowestSignalPhrase(lowest)}, ${subCheckClause(input.signals)}; deadline resolved and ` +
      'every check passed',
    gate_threshold: input.threshold,
  };
}
