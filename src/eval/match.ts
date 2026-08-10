import type { GoldenLabel } from '../contracts/label.ts';
import type { PipelineResult } from '../contracts/result.ts';
import {
  aktenzeichenMatches,
  authorityMatches,
  bescheidDateMatches,
  deadlineMatches,
} from '../golden/match.ts';

/**
 * The per-field comparators — F8 spec rule 2.
 *
 * One comparator per field, kept separate on purpose: `aktenzeichen` is exact,
 * `issuing_authority` is whitespace- and case-normalised, and the two dates are
 * exact ISO. A single "smart" comparator applied to all four would quietly make
 * the Aktenzeichen column generous, which is the one column that must not be.
 *
 * Each delegates to `src/golden/match.ts`, which is `golden/CONVENTIONS.md` in
 * code — so the rule a labeller followed and the rule the evaluator applies are
 * the same rule.
 */

export const EVAL_FIELDS = [
  'issuing_authority',
  'aktenzeichen',
  'bescheid_date',
  'deadline_end',
] as const;

export type EvalField = (typeof EVAL_FIELDS)[number];

export interface Comparator {
  field: EvalField;
  /** How this field is compared, for the reader of the table. */
  rule: string;
  matches(expected: string, actual: string): boolean;
  /** The gold value, or null when the label has nothing to say. */
  expected(label: GoldenLabel): string | null;
  /** The predicted value, or null when nothing was predicted. */
  actual(result: PipelineResult | undefined): string | null;
  /** The label declines to say — this document cannot be scored for this field. */
  unlabelled(label: GoldenLabel): boolean;
}

const neverUnlabelled = (): boolean => false;

const nonEmpty = (value: string | null | undefined): string | null =>
  value === null || value === undefined || value.trim() === '' ? null : value;

export const COMPARATORS: Record<EvalField, Comparator> = {
  issuing_authority: {
    field: 'issuing_authority',
    rule: 'whitespace- and case-normalised; the department suffix is kept',
    matches: authorityMatches,
    expected: (label) => nonEmpty(label.fields?.issuing_authority),
    actual: (result) => nonEmpty(result?.fields?.issuing_authority.value),
    unlabelled: neverUnlabelled,
  },
  aktenzeichen: {
    field: 'aktenzeichen',
    rule: 'exact — separators and spaces verbatim',
    matches: aktenzeichenMatches,
    expected: (label) => nonEmpty(label.fields?.aktenzeichen),
    actual: (result) => nonEmpty(result?.fields?.aktenzeichen.value),
    unlabelled: neverUnlabelled,
  },
  bescheid_date: {
    field: 'bescheid_date',
    rule: 'exact ISO YYYY-MM-DD',
    matches: bescheidDateMatches,
    expected: (label) => nonEmpty(label.fields?.bescheid_date),
    actual: (result) => nonEmpty(result?.fields?.bescheid_date.value),
    unlabelled: neverUnlabelled,
  },
  deadline_end: {
    field: 'deadline_end',
    rule: 'exact ISO — derived by rule, not extracted',
    matches: deadlineMatches,
    expected: (label) => nonEmpty(label.expected_deadline),
    actual: (result) => nonEmpty(result?.deadline_end),
    unlabelled: (label) => label.deadline_unlabelled === true,
  },
};

export function comparatorFor(field: EvalField): Comparator {
  return COMPARATORS[field];
}
