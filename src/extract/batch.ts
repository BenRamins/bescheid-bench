import type { Manifest, ManifestRow } from '../corpus/manifest.ts';
import type { LlmAdapter, LlmUnavailable } from '../llm/types.ts';
import type { ResolvedConfig } from '../meta/config.ts';
import { mapWithConcurrencyUntil } from '../meta/concurrency.ts';
import type { RunLogger } from '../meta/log.ts';
import { processDocument, type ProcessOutcome } from './pipeline.ts';

/**
 * Running the pipeline over many documents, and knowing when to stop.
 *
 * Extracted once `pnpm demo`, `pnpm demo:mini` and `pnpm pipeline` all needed
 * the same loop — the third consumer is what makes this a module rather than a
 * copied `for`.
 *
 * The loop itself is the boring half. The half worth having is the breaker: a
 * `LlmUnavailable` no longer kills the run (see `pipeline.ts`), which is right
 * for one long document and badly wrong for a server that has gone away. Left
 * alone, forty documents would each wait out the adapter's `LLM_TIMEOUT_MS` and
 * the run would take days to produce nothing. So consecutive failures are
 * counted, and after a few the run stops and says which documents it never
 * attempted.
 *
 * The breaker's value went up with A3.1: at a ten-minute ceiling it is the only
 * thing standing between a dead server and a corpus-length wait, and three
 * documents is thirty minutes rather than the whole run.
 *
 * Stopping is reported, never silent. A short results file that looks complete
 * is the one outcome this repo cannot ship: every metric downstream would be
 * computed over whatever happened to finish before the model died.
 */

/**
 * Consecutive unreachable-model documents before the run gives up.
 *
 * Three rather than one: a single document can exceed the context window on its
 * own merits while the server is perfectly healthy, and stopping the run over
 * that would make one long PDF cost the other forty. Three in a row is not one
 * awkward document.
 */
export const CONSECUTIVE_FAILURE_LIMIT = 3;

export interface DocumentReport {
  docId: string;
  /** 1-based, for `[7/51]`-style progress. */
  index: number;
  total: number;
  outcome: ProcessOutcome;
  ms: number;
}

export interface BatchOptions {
  config: ResolvedConfig;
  manifest: Manifest;
  adapter: LlmAdapter;
  logger?: RunLogger;
  /** Defaults to every document in the manifest. */
  rows?: readonly ManifestRow[];
  breakerLimit?: number;
  /** Called after each document, so each command keeps its own output style. */
  onDocument?: (report: DocumentReport) => void;
}

export interface BatchReport {
  /** Documents that produced a result file. */
  written: number;
  /** Of those, the ones the gate held for review. */
  held: number;
  /** Refused by the schema — the model answered, the answer was not usable. */
  refused: number;
  /** The model could not be asked at all. Says nothing about the documents. */
  unavailable: number;
  attempted: number;
  total: number;
  /** The failure that tripped the breaker, or `null` if the run completed. */
  stoppedAfter: LlmUnavailable | null;
  /** Documents never attempted, because the breaker tripped first. */
  skipped: string[];
  /** The failures-since-last-success threshold this run was configured with. */
  breakerLimit: number;
}

export async function processMany(options: BatchOptions): Promise<BatchReport> {
  const rows = options.rows ?? options.manifest.documents;
  const limit = options.breakerLimit ?? CONSECUTIVE_FAILURE_LIMIT;
  const width = options.config.pipelineConcurrency;

  const report: BatchReport = {
    written: 0,
    held: 0,
    refused: 0,
    unavailable: 0,
    attempted: 0,
    total: rows.length,
    stoppedAfter: null,
    skipped: [],
    breakerLimit: limit,
  };

  // Failures since the last success, mutated in *completion* order — not
  // dispatch order. At width 1 the two coincide, so this is identical to the
  // old "consecutive" counter there; above width 1 it generalises the same
  // safety intent to fan-out. See docs/adr/ADR-0006.
  let failuresSinceSuccess = 0;

  // `onDocument` fires in loop order at width 1. Above width 1, completions
  // can arrive out of manifest order, so reports are buffered here and flushed
  // as a contiguous prefix — the `[7/51]`-style progress line a caller prints
  // from `index` stays monotonic regardless of fan-out width.
  const pendingReports = new Map<number, DocumentReport>();
  let nextToFlush = 0;
  const flushReady = (): void => {
    while (pendingReports.has(nextToFlush)) {
      const next = pendingReports.get(nextToFlush)!;
      pendingReports.delete(nextToFlush);
      nextToFlush += 1;
      options.onDocument?.(next);
    }
  };

  const { skippedIndices } = await mapWithConcurrencyUntil(
    rows,
    width,
    async (row, index) => {
      const started = Date.now();
      const outcome = await processDocument(row.doc_id, {
        config: options.config,
        manifest: options.manifest,
        adapter: options.adapter,
        ...(options.logger !== undefined && { logger: options.logger }),
      });

      // Every field below is read and written in this one synchronous span —
      // no `await` sits between them — so a read-modify-write here can never
      // straddle another dispatch's turn, even with several in flight.
      report.attempted += 1;
      if (outcome.result !== null) {
        report.written += 1;
        if (outcome.result.gate_decision === 'needs_review') report.held += 1;
      } else if (outcome.unavailable !== null) {
        report.unavailable += 1;
      } else {
        report.refused += 1;
      }

      // Reset on anything that reached the model, including a schema violation:
      // a refused answer is still an answer, and proves the server is up.
      failuresSinceSuccess = outcome.unavailable === null ? 0 : failuresSinceSuccess + 1;
      if (failuresSinceSuccess >= limit && report.stoppedAfter === null) {
        report.stoppedAfter = outcome.unavailable;
      }

      pendingReports.set(index, {
        docId: row.doc_id,
        index: index + 1,
        total: rows.length,
        outcome,
        ms: Date.now() - started,
      });
      flushReady();

      return outcome;
    },
    () => report.stoppedAfter !== null,
  );

  // A suffix of `rows` in manifest order — mapWithConcurrencyUntil's cursor
  // only ever claims indices in ascending order, dispatched or not.
  report.skipped = skippedIndices.map((i) => rows[i]!.doc_id);

  return report;
}

/**
 * The lines every command prints after the loop, so the three of them cannot
 * drift into describing the same run differently.
 */
export function batchSummaryLines(report: BatchReport, threshold: number): string[] {
  const lines = [
    `${report.written} results, ${report.held} held for review at threshold ${threshold.toFixed(2)}` +
      (report.refused > 0 ? `, ${report.refused} refused by the schema` : ''),
  ];

  if (report.unavailable > 0) {
    lines.push(
      `${report.unavailable} document(s) were never assessed — the model could not be asked. ` +
        'They are absent from the results rather than present with empty fields.',
    );
  }

  if (report.stoppedAfter !== null) {
    lines.push(
      `STOPPED after ${report.breakerLimit} unreachable-model document(s) since the last ` +
        `success: ${report.stoppedAfter.message}`,
    );
    lines.push(
      `${report.skipped.length} document(s) were not attempted. Any metric computed now covers ` +
        `${report.attempted} of ${report.total} documents and is not comparable to a full run.`,
    );
  }

  return lines;
}
