import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import type { GoldenLabel } from '../contracts/label.ts';
import type { PipelineResult } from '../contracts/result.ts';
import { dataPaths, type ResolvedConfig } from '../meta/config.ts';
import type { EvalReport } from './metrics.ts';
import type { SweepRow } from './sweep.ts';

/**
 * `EvalRun` — F8 spec rule 3.
 *
 * Every run writes one. It records the adapter names, the model, the prompt
 * version, the threshold, the corpus provenance and the counts, because a
 * precision figure without those is not comparable to any other precision
 * figure, including one from the same repo a week later.
 */

export const EvalRunSchema = z.object({
  run_id: z.string(),
  split: z.string(),
  ran_at: z.string(),
  corpus_provenance: z.string(),
  ocr_adapter: z.string(),
  llm_adapter: z.string(),
  llm_modes: z.array(z.string()),
  models: z.array(z.string()),
  prompt_versions: z.array(z.string()),
  gate_threshold: z.number(),
  counts: z.object({
    documents: z.number(),
    results: z.number(),
    auto: z.number(),
    needs_review: z.number(),
    unprocessed: z.number(),
  }),
  fields: z.array(
    z.object({
      field: z.string(),
      precision: z.number(),
      recall: z.number(),
      n: z.number(),
      tp: z.number(),
      fp: z.number(),
      fn: z.number(),
      unlabelled: z.number(),
    }),
  ),
});

export type EvalRun = z.infer<typeof EvalRunSchema>;

const distinct = (values: readonly string[]): string[] => [...new Set(values)].sort();

/** Short, stable within a run, and derived rather than random. */
export function runIdFor(report: EvalReport, ranAt: string): string {
  return createHash('sha256')
    .update(`${report.split}:${ranAt}:${report.counts.documents}`)
    .digest('hex')
    .slice(0, 10);
}

export function buildEvalRun(
  report: EvalReport,
  labels: readonly GoldenLabel[],
  results: readonly PipelineResult[],
  config: ResolvedConfig,
  ranAt: string,
): EvalRun {
  const inSplit = results.filter((result) => result.split === report.split);
  return {
    run_id: runIdFor(report, ranAt),
    split: report.split,
    ran_at: ranAt,
    corpus_provenance: distinct(labels.map((label) => label.provenance)).join('+') || 'none',
    ocr_adapter: config.ocrAdapter,
    llm_adapter: config.llmAdapter,
    llm_modes: distinct(inSplit.map((result) => result.provenance.llm_mode)),
    models: distinct(inSplit.map((result) => result.provenance.model)),
    prompt_versions: distinct(inSplit.map((result) => result.provenance.prompt_version)),
    gate_threshold: config.gateThreshold,
    counts: report.counts,
    fields: report.rows.map((row) => ({
      field: row.field,
      precision: row.precision,
      recall: row.recall,
      n: row.n,
      tp: row.tp,
      fp: row.fp,
      fn: row.fn,
      unlabelled: row.unlabelled,
    })),
  };
}

export function writeEvalRun(run: EvalRun, config: ResolvedConfig): string {
  const dir = dataPaths(config).results;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `eval-${run.split}-${run.run_id}.json`);
  writeFileSync(path, JSON.stringify(run, null, 2) + '\n', 'utf8');
  return path;
}

/**
 * `SweepRun` — A4. `pnpm eval --sweep` previously wrote nothing: the trade-off
 * table existed only as a rendered stdout table, with no way to diff two
 * sweeps or consume the coverage/precision curve without parsing markdown.
 *
 * Shares `EvalRun`'s provenance fields (adapters, models, prompt versions,
 * corpus provenance) so a sweep record is comparable the same way an eval
 * record is; `rows` is `sweep()`'s own output, field-renamed to the
 * `snake_case` the rest of this file uses on disk. `precision` stays
 * `number | null` — `SweepRow.precision` is `null`, not `0`, exactly when the
 * gate admitted nothing at that threshold, and the JSON must keep saying so.
 */
export const SweepRowRecordSchema = z.object({
  threshold: z.number(),
  coverage: z.number(),
  precision: z.number().nullable(),
  wrong_deadlines: z.number(),
  deadline_unlabelled: z.number(),
  auto_count: z.number(),
  documents: z.number(),
});

export const SweepRunSchema = z.object({
  run_id: z.string(),
  split: z.string(),
  ran_at: z.string(),
  corpus_provenance: z.string(),
  ocr_adapter: z.string(),
  llm_adapter: z.string(),
  llm_modes: z.array(z.string()),
  models: z.array(z.string()),
  prompt_versions: z.array(z.string()),
  rows: z.array(SweepRowRecordSchema),
});

export type SweepRun = z.infer<typeof SweepRunSchema>;

/**
 * `report` is a real `evaluateSplit` call over the same split, not a
 * fabricated stand-in — `runIdFor` needs an `EvalReport` for its hash, and
 * this is the honest way to produce one on the sweep path, which otherwise
 * never computes one.
 */
export function buildSweepRun(
  rows: readonly SweepRow[],
  report: EvalReport,
  labels: readonly GoldenLabel[],
  results: readonly PipelineResult[],
  config: ResolvedConfig,
  ranAt: string,
): SweepRun {
  const inSplit = results.filter((result) => result.split === report.split);
  return {
    run_id: runIdFor(report, ranAt),
    split: report.split,
    ran_at: ranAt,
    corpus_provenance: distinct(labels.map((label) => label.provenance)).join('+') || 'none',
    ocr_adapter: config.ocrAdapter,
    llm_adapter: config.llmAdapter,
    llm_modes: distinct(inSplit.map((result) => result.provenance.llm_mode)),
    models: distinct(inSplit.map((result) => result.provenance.model)),
    prompt_versions: distinct(inSplit.map((result) => result.provenance.prompt_version)),
    rows: rows.map((row) => ({
      threshold: row.threshold,
      coverage: row.coverage,
      precision: row.precision,
      wrong_deadlines: row.wrongDeadlines,
      deadline_unlabelled: row.deadlineUnlabelled,
      auto_count: row.autoCount,
      documents: row.documents,
    })),
  };
}

export function writeSweepRun(run: SweepRun, config: ResolvedConfig): string {
  const dir = dataPaths(config).results;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `sweep-${run.split}-${run.run_id}.json`);
  writeFileSync(path, JSON.stringify(run, null, 2) + '\n', 'utf8');
  return path;
}
