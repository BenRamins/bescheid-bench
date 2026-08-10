import type { PipelineResult } from '../contracts/result.ts';
import { dominantSubCheck, lowestSignals, type SignalName } from '../confidence/signals.ts';
import { oneLine } from '../meta/cli.ts';

/**
 * The review queue — F7.S3.
 *
 * What a caseworker actually opens. Sorted ascending by confidence, so the worst
 * document is the first one they see, and every line names the signal(s) that
 * failed and why. A queue that says "12 documents need review" and nothing else
 * is a queue nobody works.
 */

export interface QueueEntry {
  docId: string;
  confidence: number;
  /** Every signal tied for lowest, holding the document back. */
  signals: readonly SignalName[];
  signalValue: number;
  /**
   * The named sub-check that dominated the hold — R4.T2.
   *
   * `rules=0.30` was the whole story on twenty of twenty-six held documents, and
   * it meant "the sender is not in our twelve-row lookup table" every time. A
   * queue line that resolves to a signal name and a number tells a caseworker to
   * go and read the source; naming the sub-check tells them what to do.
   */
  subCheck: string;
  reason: string;
  tier: string;
}

export function buildQueue(results: readonly PipelineResult[]): QueueEntry[] {
  return results
    .filter((result) => result.gate_decision === 'needs_review')
    .map((result) => {
      const lowest = lowestSignals(result.signals);
      const dominant = dominantSubCheck(result.signals.rules);
      return {
        docId: result.doc_id,
        confidence: result.document_confidence,
        signals: lowest.names,
        signalValue: lowest.value,
        subCheck: dominant === null ? 'no rule sub-check failed' : `${dominant.group}:${dominant.check}`,
        reason: oneLine(result.gate_reason),
        tier: result.tier,
      };
    })
    .sort((a, b) => a.confidence - b.confidence || a.docId.localeCompare(b.docId));
}

export function formatQueueLine(entry: QueueEntry): string {
  return [
    entry.docId.padEnd(24),
    entry.confidence.toFixed(2),
    `${entry.signals.join('+')}=${entry.signalValue.toFixed(2)}`.padEnd(22),
    // R4.T2: never a bare signal name and a number. The sub-check sits between
    // the score and the prose, so it is legible even when the line is truncated.
    entry.subCheck.padEnd(34),
    entry.reason,
  ].join('  ');
}

/**
 * The "N of M documents held..." line — shared by `scripts/queue.ts`'s stderr
 * banner and the console's `GET /api/queue` (OC-08), so the two surfaces
 * never carry separate copies that could drift apart.
 */
export function queueSummaryLine(heldCount: number, totalCount: number, threshold: number): string {
  return `${heldCount} of ${totalCount} documents held at threshold ${threshold.toFixed(2)}, worst first`;
}
