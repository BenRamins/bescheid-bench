import { renderValidityNotes } from '../golden/validity.ts';
import type { EvalReport, FieldMetrics } from './metrics.ts';

/** Markdown table rendering. Every table this project prints goes through here. */

export function markdownTable(headers: readonly string[], rows: readonly string[][]): string[] {
  const widths = headers.map((header, column) =>
    Math.max(header.length, ...rows.map((row) => (row[column] ?? '').length)),
  );
  const line = (cells: readonly string[]): string =>
    `| ${cells.map((cell, i) => (cell ?? '').padEnd(widths[i]!)).join(' | ')} |`;

  return [
    line(headers),
    `|${widths.map((width) => '-'.repeat(width + 2)).join('|')}|`,
    ...rows.map(line),
  ];
}

const pct = (value: number): string => value.toFixed(3);

/**
 * Nothing in this split was processed at all — run 3.
 *
 * Distinct from "processed and got it wrong", and the difference is the whole
 * point. `evaluateSplit` counts the **labels** as its denominator, deliberately:
 * a document the pipeline refused still counts against recall, because scoring
 * only what survived would flatter every number. That rule is right, and it has
 * one blind spot — a corpus whose documents are not on disk at all produces the
 * same arithmetic as a corpus the pipeline failed on completely. Both come out
 * `0.000`.
 *
 * It bit this repo directly. `pnpm smoke` runs `pnpm reset --yes`, `pnpm demo`
 * rebuilds only the synthetic corpus, and the next `pnpm eval --all` reported
 * `issuing_authority 0.000 / 0.000` for OParl — a figure that reads as total
 * extraction failure and meant "these 23 PDFs are not here". That is the same
 * reading failure `src/golden/validity.ts` exists to prevent, arrived at from a
 * different direction: a number whose surface meaning is not its real one.
 *
 * So when *no* document in the split produced a result, the columns print `—`
 * and a line says the corpus is absent and how to restore it. A partially
 * processed split still prints its zeros — those are real, and the existing
 * `N unprocessed` count already qualifies them.
 */
export function isCorpusAbsent(report: EvalReport): boolean {
  return report.counts.documents > 0 && report.counts.results === 0;
}

export function metricsRows(rows: readonly FieldMetrics[], absent = false): string[][] {
  return rows.map((row) => [
    row.field,
    absent ? '—' : pct(row.precision),
    absent ? '—' : pct(row.recall),
    String(row.n),
  ]);
}

export function renderMetricsTable(report: EvalReport): string[] {
  return markdownTable(
    ['field', 'precision', 'recall', 'n'],
    metricsRows(report.rows, isCorpusAbsent(report)),
  );
}

/**
 * The named absence that replaces the zeros — run 3. Empty when the corpus is
 * present, so a normal run prints nothing extra.
 *
 * No line begins with `|`: F8.S2.T3 pins the sweep's table-row count.
 */
export function renderAbsentNote(report: EvalReport, corpus?: string): string[] {
  if (!isCorpusAbsent(report)) return [];
  const name = corpus === undefined ? 'this corpus' : `the ${corpus} corpus`;
  return [
    `corpus absent: ${report.counts.documents} labelled document(s) in the ${report.split} split ` +
      `and no results on disk — nothing has been processed, so the columns above are not zeros ` +
      `and must not be read as extraction failure.`,
    corpus === 'oparl'
      ? '  restore with `pnpm fetch:oparl` then `pnpm pipeline --corpus=oparl`.'
      : `  run the pipeline over ${name} to populate them.`,
  ];
}

/** How each field was compared, printed under the table rather than in it. */
export function renderMatchRules(report: EvalReport): string[] {
  return report.rows.map((row) => `- ${row.field}: ${row.rule}`);
}

/**
 * The fields this corpus is **not** scored on, and why — V1.T2.
 *
 * Printed next to every metrics table. The rule the module docstring in
 * `src/golden/validity.ts` argues for is that an invalid comparison must be
 * neither scored nor silently dropped; this is the "neither silently dropped"
 * half, and it is the half that is easy to forget.
 */
export function renderExcludedNote(report: EvalReport): string[] {
  return renderValidityNotes(report.excluded, report.noGroundTruth);
}

/**
 * Names how many documents were excluded from the `deadline_end` row because
 * the label carries `deadline_unlabelled` rather than a value — silent
 * exclusion would be worse than the false-positive it replaces. Empty when
 * the count is zero, so a fully-labelled corpus prints nothing extra.
 */
export function renderUnlabelledNote(report: EvalReport): string[] {
  const count = report.rows.find((row) => row.field === 'deadline_end')?.unlabelled ?? 0;
  if (count === 0) return [];
  return [
    `${count} document${count === 1 ? '' : 's'} in the ${report.split} split ` +
      `${count === 1 ? 'has' : 'have'} no expected_deadline yet (deadline_unlabelled) — excluded ` +
      'from the deadline_end row above; the three field rows are unaffected.',
  ];
}
