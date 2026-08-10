import type { PipelineResult } from '../contracts/result.ts';
import type { LlmAdapter } from '../llm/types.ts';
import { resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import type { RubricInput } from '../eval/rubric.ts';
import { generateForResult, type GeneratedDocument, type GenerationOutcome } from './generate.ts';
import { writeGenerated } from './store.ts';

/**
 * The batch loop — generate for every document the gate admitted.
 *
 * Sequential, like `processDocument`'s default: generation is one long
 * completion per document against a single local model, and fanning out here
 * would contend with whatever else is holding that model. Nothing about the
 * result depends on the order.
 *
 * `pageTextFor` is a parameter rather than an `analyzeDocument` call so this
 * loop can be driven without OCR, a corpus on disk, or a model — which is what
 * `run.test.ts` does. The CLI supplies the real one.
 */

export interface RunOptions {
  results: readonly PipelineResult[];
  adapter: LlmAdapter;
  pageTextFor: (docId: string) => Promise<string>;
  config?: ResolvedConfig;
  /** Do not write to `$DATA_DIR/generated/`; used by tests that want the values. */
  dryRun?: boolean;
  onOutcome?: (outcome: GenerationOutcome) => void;
  now?: () => string;
}

export interface RunSummary {
  generated: GeneratedDocument[];
  /** Held by the gate — the expected outcome, not an error. */
  skipped: { doc_id: string; reason: string }[];
  /** Admitted, but the model could not answer. */
  failed: { doc_id: string; reason: string }[];
}

export async function generateAll(options: RunOptions): Promise<RunSummary> {
  const config = options.config ?? resolveConfig();
  const summary: RunSummary = { generated: [], skipped: [], failed: [] };

  for (const result of options.results) {
    // The page is only read for a document that will actually be generated for.
    // A held document must cost nothing here — not an OCR pass, not a cache
    // read, not a model call.
    const outcome =
      result.gate_decision === 'auto'
        ? await generateForResult(result, {
            adapter: options.adapter,
            pageText: await options.pageTextFor(result.doc_id),
            ...(options.now === undefined ? {} : { now: options.now }),
          })
        : await generateForResult(result, { adapter: options.adapter, pageText: '' });

    options.onOutcome?.(outcome);

    if (outcome.status === 'generated') {
      if (options.dryRun !== true) writeGenerated(outcome.document, config);
      summary.generated.push(outcome.document);
    } else if (outcome.status === 'skipped') {
      summary.skipped.push({ doc_id: outcome.doc_id, reason: outcome.reason });
    } else {
      summary.failed.push({ doc_id: outcome.doc_id, reason: outcome.reason });
    }
  }

  return summary;
}

/** A stored generation, as the rubric wants to see it. */
export function toRubricInput(document: GeneratedDocument): RubricInput {
  return {
    doc_id: document.doc_id,
    summary: document.summary,
    action_items: document.action_items,
    draft_reply: document.draft_reply,
    deadline_end: document.deadline_end,
    issuing_authority: document.extracted.issuing_authority,
    rule_applied: document.rule_applied,
  };
}

export function runSummaryLines(summary: RunSummary): string[] {
  const lines = [
    `generated: ${summary.generated.length}`,
    `skipped (gate held the document): ${summary.skipped.length}`,
    `failed (model could not answer): ${summary.failed.length}`,
  ];
  for (const failure of summary.failed) lines.push(`  ${failure.doc_id} — ${failure.reason}`);
  return lines;
}
