import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { GoldenLabel } from '../contracts/label.ts';
import type { PipelineResult } from '../contracts/result.ts';
import { unavailableSignals } from '../confidence/signals.ts';
import { wouldPass } from '../gate/gate.ts';
import { repoPaths } from '../meta/config.ts';
import { COMPARATORS } from './match.ts';

/**
 * The threshold trade-off table — F8 spec rule 4. **This is the artefact's
 * thesis**: how much automation do you buy, and what does it cost you in missed
 * Fristen?
 *
 * Three columns, and the third is the one that matters:
 *
 * - `coverage` — the share of the split the gate would let through.
 * - `precision (auto)` — how often a value inside the auto set is right,
 *   micro-averaged over the **three extracted fields**.
 * - `wrong deadlines passed` — auto documents whose derived `deadline_end` does
 *   not equal the label's `expected_deadline`.
 *
 * The deadline is deliberately **excluded from the precision column**. If it
 * were folded in, a wrong deadline would be one more decimal place of erosion in
 * a number that already looks fine. It gets its own column because it is not
 * commensurable with the others: an extraction error costs a correction, a
 * missed Frist costs the case. Counted against `expected_deadline`, not against
 * extraction success — a document whose three fields are perfect and whose
 * deadline is wrong counts here and nowhere else.
 */

export const ThresholdsConfigSchema = z.object({
  thresholds: z.array(z.number().min(0).max(1)).min(1),
});

export function loadThresholds(): number[] {
  const parsed = ThresholdsConfigSchema.parse(
    JSON.parse(readFileSync(join(repoPaths.config, 'thresholds.json'), 'utf8')),
  );
  return [...parsed.thresholds].sort((a, b) => a - b);
}

const EXTRACTED_FIELDS = ['issuing_authority', 'aktenzeichen', 'bescheid_date'] as const;

export interface SweepRow {
  threshold: number;
  coverage: number;
  /**
   * Micro-averaged over the three extracted fields, within the auto set.
   *
   * `null` when the gate admitted nothing, because precision is then
   * *undefined* — there were no predictions to be right or wrong about.
   * Printing `0.000` there stated the opposite of the truth: at a threshold
   * nothing clears, you automate nothing and therefore get nothing wrong, and a
   * reader comparing rows saw accuracy collapsing as the gate tightened. This is
   * the artefact's thesis table, so the cell has to mean what it says.
   */
  precision: number | null;
  /** Auto documents whose derived deadline disagrees with the label. */
  wrongDeadlines: number;
  /** Auto documents excluded from wrongDeadlines because the label does not say. */
  deadlineUnlabelled: number;
  autoCount: number;
  documents: number;
}

export interface SweepInput {
  labels: readonly GoldenLabel[];
  results: readonly PipelineResult[];
  split?: string;
  thresholds?: readonly number[];
}

export function sweep(input: SweepInput): SweepRow[] {
  const split = input.split ?? 'dev';
  const thresholds = input.thresholds ?? loadThresholds();
  const inSplit = input.labels.filter((label) => label.split === split);
  const byId = new Map(input.results.map((result) => [result.doc_id, result]));

  return thresholds.map((threshold) => {
    let autoCount = 0;
    let correct = 0;
    let predicted = 0;
    let wrongDeadlines = 0;
    let deadlineUnlabelled = 0;

    for (const label of inSplit) {
      const result = byId.get(label.doc_id);
      if (result === undefined) continue;
      // The sweep re-applies the *gate's own* rule at each threshold rather than
      // a second copy of it, which is why the unavailable-signal list is passed
      // through here too: a document the gate would never auto-approve must not
      // appear in a coverage figure at any threshold.
      if (
        !wouldPass(
          result.document_confidence,
          result.deadline_status,
          threshold,
          unavailableSignals(result.signals),
        )
      ) {
        continue;
      }

      autoCount += 1;

      for (const field of EXTRACTED_FIELDS) {
        const comparator = COMPARATORS[field];
        const actual = comparator.actual(result);
        if (actual === null) continue;
        predicted += 1;
        const expected = comparator.expected(label);
        if (expected !== null && comparator.matches(expected, actual)) correct += 1;
      }

      // Against expected_deadline, never against whether extraction "worked".
      if (label.deadline_unlabelled === true) {
        deadlineUnlabelled += 1;
      } else if (result.deadline_end !== label.expected_deadline) {
        wrongDeadlines += 1;
      }
    }

    return {
      threshold,
      coverage: inSplit.length === 0 ? 0 : autoCount / inSplit.length,
      precision: predicted === 0 ? null : correct / predicted,
      wrongDeadlines,
      deadlineUnlabelled,
      autoCount,
      documents: inSplit.length,
    };
  });
}
