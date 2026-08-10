import type { GoldenLabel } from '../contracts/label.ts';
import { readAllResults } from '../extract/results.ts';
import { validityFor } from '../golden/validity.ts';
import { resolveConfig, type CorpusName } from '../meta/config.ts';
import { errLine, outLine } from '../meta/cli.ts';
import { evaluateSplit } from './metrics.ts';
import { benchmarkTable, readOcrBenchmark } from './ocr-benchmark.ts';
import { buildEvalRun, writeEvalRun } from './record.ts';
import {
  renderAbsentNote,
  renderExcludedNote,
  renderMatchRules,
  renderMetricsTable,
  renderUnlabelledNote,
} from './table.ts';

/**
 * The body of `pnpm eval`, downstream of the seal guard in `scripts/eval.ts`.
 *
 * The provenance banner is printed by the caller, on line 1, before anything is
 * computed — F8 spec rule 5.
 */

export interface EvalOptions {
  split: string;
  sweep: boolean;
  labels: readonly GoldenLabel[];
  /**
   * Which corpus's ground-truth validity contract applies — V1.T2. Defaults to
   * the synthetic corpus, where every field is comparable, so every pre-V1
   * invocation prints byte-identically.
   */
  corpus?: CorpusName;
  /**
   * Where the counts, match rules and run-record path go. `pnpm demo` sends them
   * to stderr so stdout ends on the metrics table itself, which is what the
   * demo's first minute is for.
   */
  trailer?: 'stdout' | 'stderr';
}

/**
 * The XFUND-DE row — R2.T3.
 *
 * Its own block, under its own banner, never merged into a figure computed on
 * the synthetic corpus (run-2 locked decision 6). The two measure different
 * things on different documents with ground truth of different origins, and a
 * single blended number would be the most misleading thing this repo could
 * print. Absent when nothing has been scored yet, which is the honest state on a
 * machine that has not fetched the archive.
 */
function renderBenchmarkBlock(config: ReturnType<typeof resolveConfig>): string[] {
  const record = readOcrBenchmark(config);
  if (record === null) return [];
  return ['', ...benchmarkTable(record)];
}

/** Returns the process exit code. */
export async function runEval(options: EvalOptions): Promise<number> {
  const config = resolveConfig();
  const results = readAllResults(config);

  if (results.length === 0) {
    outLine(`no results in ${config.dataDir} — run \`pnpm pipeline\` first.`);
    outLine(
      `${options.labels.filter((l) => l.split === options.split).length} labelled documents are ` +
        `waiting in the ${options.split} split.`,
    );
    return 0;
  }

  const validity = validityFor(options.corpus ?? 'synthetic');

  if (options.sweep) {
    const { printSweep } = await import('./sweep-view.ts');
    return printSweep({ labels: options.labels, results, config, split: options.split, validity });
  }

  const report = evaluateSplit(options.labels, results, options.split, validity);
  const excluded = [
    ...renderAbsentNote(report, options.corpus ?? 'synthetic'),
    ...renderExcludedNote(report),
  ];

  const trailer = (options.trailer ?? 'stdout') === 'stdout' ? outLine : errLine;

  const run = buildEvalRun(report, options.labels, results, config, new Date().toISOString());
  const path = writeEvalRun(run, config);

  if (options.trailer === 'stderr') {
    // Trailer first, so the table is the last thing on stdout.
    trailer(
      `${report.counts.documents} documents in the ${report.split} split — ` +
        `${report.counts.auto} auto, ${report.counts.needs_review} needs_review` +
        (report.counts.unprocessed > 0 ? `, ${report.counts.unprocessed} unprocessed` : ''),
    );
    for (const line of renderMatchRules(report)) trailer(line);
    for (const line of renderUnlabelledNote(report)) trailer(line);
    for (const line of excluded) trailer(line);
    trailer(`run record: ${path}`);
    for (const line of renderMetricsTable(report)) outLine(line);
    for (const line of renderBenchmarkBlock(config)) outLine(line);
    return 0;
  }

  for (const line of renderMetricsTable(report)) outLine(line);
  if (excluded.length > 0) {
    outLine('');
    for (const line of excluded) outLine(line);
  }
  for (const line of renderBenchmarkBlock(config)) outLine(line);
  outLine('');
  trailer(
    `${report.counts.documents} documents in the ${report.split} split — ` +
      `${report.counts.auto} auto, ${report.counts.needs_review} needs_review` +
      (report.counts.unprocessed > 0 ? `, ${report.counts.unprocessed} unprocessed` : ''),
  );
  for (const line of renderUnlabelledNote(report)) trailer(line);
  outLine('');
  outLine('match rules:');
  for (const line of renderMatchRules(report)) outLine(line);
  outLine('');
  outLine(`run record: ${path}`);

  return 0;
}
