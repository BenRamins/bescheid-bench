import type { GoldenLabel } from '../contracts/label.ts';
import type { PipelineResult } from '../contracts/result.ts';
import { errLine, outLine } from '../meta/cli.ts';
import type { CorpusValidity } from '../golden/validity.ts';
import type { ResolvedConfig } from '../meta/config.ts';
import { evaluateSplit } from './metrics.ts';
import { buildSweepRun, writeSweepRun } from './record.ts';
import { sweep } from './sweep.ts';
import { markdownTable } from './table.ts';

/**
 * Prints the sweep, and nothing but the table itself on stdout.
 *
 * F8.S2.T3 asserts `pnpm eval --sweep | grep -c '^|'` is exactly 7 — a header, a
 * separator and one row per configured threshold — so no other line printed here
 * may begin with a pipe. The provenance banner is line 1, printed by the caller.
 *
 * A4: also writes a `SweepRun` record next to the eval record and prints its
 * path on **stderr** — stdout purity is the constraint above, not a place to
 * relax for this.
 */

export interface SweepViewOptions {
  labels: readonly GoldenLabel[];
  results: readonly PipelineResult[];
  config: ResolvedConfig;
  split?: string;
  /**
   * The corpus's ground-truth validity contract — V1.T2. Only the run record's
   * field rows are affected; the sweep table itself counts gate decisions and
   * wrong deadlines, not per-field precision.
   */
  validity?: CorpusValidity;
}

/**
 * Coverage per tier and per corpus — R4.T3.
 *
 * The pooled figure (0.485 at the time this was written) is an average over
 * three populations that behave completely differently: clean synthetic
 * documents, deliberately damaged ones, and real municipal papers the pipeline
 * correctly refuses. Averaging them produces a number that describes none of
 * them and flatters the middle. Printed on **stderr**, because F8.S2.T3 asserts
 * that stdout carries exactly seven lines beginning with a pipe.
 */
function coverageByGroup(options: SweepViewOptions, split: string): string[] {
  const labels = options.labels.filter((label) => label.split === split);
  const byId = new Map(options.results.map((result) => [result.doc_id, result]));

  // A document's group is its corpus first, then its tier — a degraded XFUND
  // page and a degraded synthetic page are not the same population.
  const groups = new Map<string, { total: number; auto: number }>();
  for (const label of labels) {
    const result = byId.get(label.doc_id);
    if (result === undefined) continue;
    const corpus = label.provenance === 'synthetic' ? 'synthetic' : label.provenance;
    const key = `${corpus}/${result.tier}`;
    const bucket = groups.get(key) ?? { total: 0, auto: 0 };
    bucket.total += 1;
    if (result.gate_decision === 'auto') bucket.auto += 1;
    groups.set(key, bucket);
  }

  if (groups.size === 0) return [];
  const lines = [
    `coverage at the configured threshold, per corpus and tier (${split} split) —`,
    '  a pooled figure across these would describe none of them:',
  ];
  for (const [key, bucket] of [...groups.entries()].sort()) {
    const share = bucket.total === 0 ? 0 : bucket.auto / bucket.total;
    lines.push(`  ${key.padEnd(28)} ${bucket.auto}/${bucket.total} auto  (${share.toFixed(3)})`);
  }
  return lines;
}

export function printSweep(options: SweepViewOptions): number {
  const split = options.split ?? 'dev';
  const rows = sweep({ labels: options.labels, results: options.results, split });

  const table = markdownTable(
    ['threshold', 'coverage', 'precision (auto)', 'wrong deadlines passed'],
    rows.map((row) => [
      row.threshold.toFixed(2),
      row.coverage.toFixed(3),
      // Undefined, not zero — see `SweepRow.precision`.
      row.precision === null ? '—' : row.precision.toFixed(3),
      String(row.wrongDeadlines),
    ]),
  );

  for (const line of table) outLine(line);
  for (const line of coverageByGroup(options, split)) errLine(line);

  outLine('');
  outLine(
    `${rows[0]?.documents ?? 0} documents in the ${split} split. coverage is the share the gate ` +
      'lets through; precision is micro-averaged over the three extracted fields inside that set.',
  );
  outLine(
    'wrong deadlines passed counts auto documents whose derived deadline_end differs from the ' +
      "label's expected_deadline — the column that costs a case rather than a correction.",
  );
  if (rows.some((row) => row.precision === null)) {
    outLine(
      'precision reads — where the gate admitted nothing: with no predictions there is nothing ' +
        'to be right or wrong about, so precision is undefined rather than zero.',
    );
  }

  const unlabelledInSplit = options.labels.filter(
    (label) => label.split === split && label.deadline_unlabelled === true,
  ).length;
  if (unlabelledInSplit > 0) {
    outLine(
      `${unlabelledInSplit} document${unlabelledInSplit === 1 ? '' : 's'} in the ${split} split ` +
        `${unlabelledInSplit === 1 ? 'has' : 'have'} no expected_deadline yet (deadline_unlabelled) ` +
        'and are excluded from wrong deadlines passed rather than counted against it.',
    );
  }

  const report = evaluateSplit(options.labels, options.results, split, options.validity);
  const run = buildSweepRun(
    rows,
    report,
    options.labels,
    options.results,
    options.config,
    new Date().toISOString(),
  );
  const path = writeSweepRun(run, options.config);
  errLine(`sweep record: ${path}`);

  return 0;
}
