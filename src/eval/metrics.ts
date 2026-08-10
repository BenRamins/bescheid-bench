import type { GoldenLabel, Split } from '../contracts/label.ts';
import type { PipelineResult } from '../contracts/result.ts';
import {
  comparableFields,
  excludedFields,
  type AbsentField,
  type CorpusValidity,
  type FieldValidity,
} from '../golden/validity.ts';
import { COMPARATORS, EVAL_FIELDS, type EvalField } from './match.ts';

/**
 * Per-field precision and recall — F8 spec rule 1.
 *
 * The counting rule, stated once so the table means something:
 *
 * - The denominator population is **the labels in the split**, not the results
 *   on disk. A document the pipeline refused outright still counts against
 *   recall; scoring only what survived would flatter every number.
 * - **TP** — a value was predicted and it matches the label.
 * - **FP** — a value was predicted and it does not match.
 * - **FN** — the label has a value and it was not correctly predicted, whether
 *   because nothing was predicted or because the prediction was wrong.
 *
 * A wrong prediction therefore counts as both an FP and an FN. That is the
 * standard convention for single-value extraction and it is the pessimistic one:
 * a wrong Aktenzeichen is both a thing you got wrong and a thing you failed to
 * get right.
 */

export interface FieldMetrics {
  field: EvalField;
  rule: string;
  precision: number;
  recall: number;
  /** Documents in the split whose label carries a value for this field. */
  n: number;
  tp: number;
  fp: number;
  fn: number;
  /** Documents where nothing at all was predicted. */
  missing: number;
  /** Documents excluded because the label does not say. */
  unlabelled: number;
}

export interface EvalCounts {
  documents: number;
  results: number;
  auto: number;
  needs_review: number;
  /** Labelled documents in the split with no result on disk at all. */
  unprocessed: number;
}

export interface EvalReport {
  split: string;
  rows: FieldMetrics[];
  counts: EvalCounts;
  /**
   * Fields left out of `rows` because the corpus's ground truth measures a
   * different concept — V1.T2. Never empty by accident: `evaluateSplit` fills it
   * from the corpus's declared validity, and every renderer prints it, so a
   * field can be excluded from the table and impossible to overlook at once.
   */
  excluded: readonly FieldValidity[];
  /** Fields the corpus has no ground truth for at all, each with a reason. */
  noGroundTruth: readonly AbsentField[];
}

function ratio(numerator: number, denominator: number): number {
  return denominator === 0 ? 0 : numerator / denominator;
}

export function scoreField(
  field: EvalField,
  labels: readonly GoldenLabel[],
  byId: Map<string, PipelineResult>,
): FieldMetrics {
  const comparator = COMPARATORS[field];
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let n = 0;
  let missing = 0;
  let unlabelled = 0;

  for (const label of labels) {
    if (comparator.unlabelled(label)) {
      unlabelled += 1;
      continue;
    }

    const expected = comparator.expected(label);
    const actual = comparator.actual(byId.get(label.doc_id));

    if (expected === null) {
      // Nothing to be right or wrong about — an adversarial file has no
      // Aktenzeichen. A value predicted anyway is still a false positive.
      if (actual !== null) fp += 1;
      continue;
    }

    n += 1;
    if (actual === null) {
      missing += 1;
      fn += 1;
      continue;
    }
    if (comparator.matches(expected, actual)) tp += 1;
    else {
      fp += 1;
      fn += 1;
    }
  }

  return {
    field,
    rule: comparator.rule,
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
    n,
    tp,
    fp,
    fn,
    missing,
    unlabelled,
  };
}

/**
 * `validity` names which fields this corpus may be scored on at all — V1.T2.
 *
 * Omitted, every field is scored, which is the right default for a corpus whose
 * labels are the values on its own pages. Supplied, a `different_concept` field
 * is dropped from `rows` **and** carried in `excluded` so the surface printing
 * the table has to name it: the failure mode being fixed is a zero that reads as
 * an extraction failure, and a silent omission is the same defect with the
 * evidence removed.
 */
export function evaluateSplit(
  labels: readonly GoldenLabel[],
  results: readonly PipelineResult[],
  split: Split | string,
  validity?: CorpusValidity,
): EvalReport {
  const inSplit = labels.filter((label) => label.split === split);
  const byId = new Map(results.map((result) => [result.doc_id, result]));
  const relevant = inSplit.map((label) => byId.get(label.doc_id)).filter((r) => r !== undefined);
  const fields = validity === undefined ? EVAL_FIELDS : comparableFields(validity);

  return {
    split,
    rows: fields.map((field) => scoreField(field, inSplit, byId)),
    excluded: validity === undefined ? [] : excludedFields(validity),
    noGroundTruth: validity?.noGroundTruth ?? [],
    counts: {
      documents: inSplit.length,
      results: relevant.length,
      auto: relevant.filter((r) => r.gate_decision === 'auto').length,
      needs_review: relevant.filter((r) => r.gate_decision === 'needs_review').length,
      unprocessed: inSplit.length - relevant.length,
    },
  };
}
