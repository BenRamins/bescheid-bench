import { readAllResults } from '../extract/results.ts';
import { provenanceBanner } from '../eval/report.ts';
import { buildQueue, queueSummaryLine } from '../gate/queue.ts';
import { readLabels } from '../golden/labels.ts';
import type { ResolvedConfig } from '../meta/config.ts';

/**
 * `src/console/queue-view.ts` — OC-08 (closes backlog item A2).
 *
 * `GET /api/queue` renders `buildQueue` — the exact held-document set and
 * worst-first order `pnpm queue` prints — as data for a real `<table>`.
 * Nothing here re-filters or re-sorts: `buildQueue` is the single source of
 * that logic (PRD § The one architectural rule). The one deliberate
 * departure from `QueueEntry` is `reason`, read straight off the
 * `PipelineResult` rather than through `oneLine()` — that function's 132-char
 * clip exists for `pnpm queue`'s 180-column terminal, which the browser does
 * not have.
 */

export interface QueueViewEntry {
  readonly docId: string;
  readonly tier: string;
  readonly confidence: number;
  /** Every signal tied for lowest, holding the document back — not a second, bare confidence column (backlog item A2). */
  readonly signals: readonly string[];
  readonly signalValue: number;
  /** `gate_reason`, in full and untruncated. */
  readonly reason: string;
}

export interface QueueViewBody {
  readonly banner: string;
  /** Byte-identical to `pnpm queue`'s own "N of M documents held..." stderr line. */
  readonly summary: string;
  readonly heldCount: number;
  readonly totalCount: number;
  readonly threshold: number;
  /** `pnpm queue`'s own extra line, verbatim, set only when nothing is held. */
  readonly emptyNote: string | null;
  readonly entries: readonly QueueViewEntry[];
}

const NOTHING_HELD = 'nothing held — every document cleared the gate';

export function buildQueueView(config: ResolvedConfig): QueueViewBody {
  const results = readAllResults(config);
  const queue = buildQueue(results);
  const resultByDocId = new Map(results.map((result) => [result.doc_id, result]));

  const entries: QueueViewEntry[] = queue.map((entry) => ({
    docId: entry.docId,
    tier: entry.tier,
    confidence: entry.confidence,
    signals: entry.signals,
    signalValue: entry.signalValue,
    reason: resultByDocId.get(entry.docId)!.gate_reason,
  }));

  return {
    banner: provenanceBanner(readLabels()),
    summary: queueSummaryLine(queue.length, results.length, config.gateThreshold),
    heldCount: queue.length,
    totalCount: results.length,
    threshold: config.gateThreshold,
    emptyNote: queue.length === 0 ? NOTHING_HELD : null,
    entries,
  };
}
