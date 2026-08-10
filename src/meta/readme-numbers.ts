import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readOcrBenchmark } from '../eval/ocr-benchmark.ts';
import { latestAuthorityAbRun, latestNoVorlageRun } from '../eval/no-vorlage.ts';
import { readAllResults } from '../extract/results.ts';
import { readLabels } from '../golden/labels.ts';
import { evaluateSplit } from '../eval/metrics.ts';
import { excludedFields, validityFor } from '../golden/validity.ts';
import {
  corpusPaths,
  repoPaths,
  resolveConfig,
  type CorpusName,
  type ResolvedConfig,
} from './config.ts';
import { repoRoot } from './env.ts';

/**
 * Every number README.md is allowed to state, computed from committed run
 * records — R6.T3.
 *
 * The README went stale, and it went stale in the worst possible way for this
 * project: it led with a metrics table measured on a corpus that no longer
 * matched the repo, under a heading asserting that all the numbers were
 * synthetic, on a run where two of the three corpora were real. For an artefact
 * whose stated product is the honesty of its numbers, a README nobody can trust
 * is the most expensive inconsistency available.
 *
 * So the README's figures are **derived**, and a test asserts the file matches.
 * Mutating one figure in README.md makes `pnpm test src/meta/readme-numbers`
 * fail. The point is not that a human cannot edit the README — it is that a
 * human cannot edit a *number* in it and have the suite stay green.
 *
 * Only figures appear here. Prose is a human's job.
 */

export interface ReadmeNumbers {
  /** `field → "precision/recall"` on the synthetic dev split. */
  readonly synthetic: Record<string, string>;
  readonly syntheticDocuments: number;
  /** `field → "precision/recall"` on the OParl dev split. */
  readonly oparl: Record<string, string>;
  readonly oparlDocuments: number;
  /**
   * OParl fields excluded from scoring because the ground truth denotes a
   * different concept — V1.T2. Here so the README's exclusion line is pinned by
   * the same test as its figures: a table that quietly regrows a row, or an
   * exclusion nobody states, is the defect V1 exists to end.
   */
  readonly oparlExcluded: readonly string[];
  /**
   * The out-of-domain re-run with `kommunale_vorlage` disabled — V2.
   *
   * Pinned here because the README's honest version of the 23/23 claim rests on
   * these counts, and the margin figures are what stop "23/23 refused" from
   * being quoted without "0/23 came near the boundary". Null before the run has
   * been made on this machine.
   */
  readonly noVorlage: {
    readonly documents: number;
    readonly unknownOnEvidence: number;
    readonly misclassified: number;
    readonly remedyHeading: number;
    readonly remedyPhrase: number;
  } | null;
  /**
   * The letterhead second-opinion A/B — V3.T3.
   *
   * Every figure, both arms, whether or not it flattered the fallback. The
   * `enabledByDefault` flag is here so the README cannot state the improvement
   * without stating that the pipeline does not use it.
   */
  readonly authorityAb: {
    readonly scored: number;
    readonly fired: number;
    readonly beforeAuthorityRecall: string;
    readonly afterAuthorityRecall: string;
    readonly beforeDeadlineRecall: string;
    readonly afterDeadlineRecall: string;
    readonly beforeCoverage: string;
    readonly afterCoverage: string;
    readonly enabledByDefault: boolean;
  } | null;
  /** `engine → accuracy`, XFUND-DE. */
  readonly ocr: Record<string, string>;
  readonly ocrPages: number;
  /** The R4.T4 headline pair, as shares. */
  readonly cleanAdmitted: string;
  readonly degradedHeld: string;
}

const three = (value: number): string => value.toFixed(3);

/**
 * One corpus's field table, scored only on the fields its ground truth can
 * actually adjudicate — V1.T2.
 *
 * Before V1 this produced four OParl rows, two of them `0.000/0.000` against
 * ground truth denoting something else, and those two zeros reached the README.
 * They are gone from here rather than deleted from the README by hand: a number
 * a human removes comes back, and a number this function never emits cannot.
 */
function fieldTable(
  corpus: CorpusName,
  config: ResolvedConfig,
  split: string,
): { table: Record<string, string>; documents: number } {
  const labels = readLabels(corpusPaths(corpus).labels);
  const report = evaluateSplit(labels, readAllResults(config), split, validityFor(corpus));
  const table: Record<string, string> = {};
  for (const row of report.rows) {
    table[row.field] = `${three(row.precision)}/${three(row.recall)}`;
  }
  return { table, documents: report.counts.documents };
}

/** The gate's two headline rates, over the synthetic dev split — R4.T4. */
export function headlineRates(config: ResolvedConfig): {
  cleanAdmitted: string;
  degradedHeld: string;
} {
  const byId = new Map(readAllResults(config).map((result) => [result.doc_id, result]));
  const tally = { clean: { n: 0, auto: 0 }, degraded: { n: 0, auto: 0 } };
  for (const label of readLabels(repoPaths.labels)) {
    if (label.split !== 'dev') continue;
    const result = byId.get(label.doc_id);
    if (result === undefined) continue;
    if (result.tier !== 'clean' && result.tier !== 'degraded') continue;
    const bucket = tally[result.tier];
    bucket.n += 1;
    if (result.gate_decision === 'auto') bucket.auto += 1;
  }
  return {
    cleanAdmitted: tally.clean.n === 0 ? '0.000' : three(tally.clean.auto / tally.clean.n),
    degradedHeld:
      tally.degraded.n === 0
        ? '0.000'
        : three((tally.degraded.n - tally.degraded.auto) / tally.degraded.n),
  };
}

export function readmeNumbers(config: ResolvedConfig = resolveConfig()): ReadmeNumbers {
  const synthetic = fieldTable('synthetic', config, 'dev');
  const oparl = fieldTable('oparl', config, 'dev');
  const benchmark = readOcrBenchmark(config);
  const rates = headlineRates(config);
  const noVorlage = latestNoVorlageRun(config);
  const ab = latestAuthorityAbRun(config);

  const ocr: Record<string, string> = {};
  for (const engine of benchmark?.engines ?? []) ocr[engine.engine] = three(engine.accuracy);

  return {
    synthetic: synthetic.table,
    syntheticDocuments: synthetic.documents,
    oparl: oparl.table,
    oparlDocuments: oparl.documents,
    oparlExcluded: excludedFields(validityFor('oparl')).map((entry) => entry.field),
    noVorlage:
      noVorlage === null
        ? null
        : {
            documents: noVorlage.counts.documents,
            unknownOnEvidence: noVorlage.counts.unknown_on_evidence,
            misclassified: noVorlage.counts.misclassified_as_verwaltungsakt,
            remedyHeading: noVorlage.margin.remedy_heading,
            remedyPhrase: noVorlage.margin.remedy_phrase,
          },
    authorityAb:
      ab === null
        ? null
        : {
            scored: ab.scored,
            fired: ab.fired,
            beforeAuthorityRecall: three(ab.before.issuing_authority_recall),
            afterAuthorityRecall: three(ab.after.issuing_authority_recall),
            beforeDeadlineRecall: three(ab.before.deadline_end_recall),
            afterDeadlineRecall: three(ab.after.deadline_end_recall),
            beforeCoverage: three(ab.before.coverage),
            afterCoverage: three(ab.after.coverage),
            enabledByDefault: ab.enabled_by_default,
          },
    ocr,
    ocrPages: benchmark?.engines[0]?.n ?? 0,
    cleanAdmitted: rates.cleanAdmitted,
    degradedHeld: rates.degradedHeld,
  };
}

/**
 * The committed record the README is checked against — R6.T3.
 *
 * `data/results/` is git-ignored, so "generated from committed run records"
 * needs an artefact that is actually committed. `run-numbers.json` is it:
 * `pnpm readme:numbers` recomputes it from the live run records, and the test
 * compares README.md against *this file* rather than against whatever happens to
 * be in `$DATA_DIR` on the machine running the suite.
 *
 * That indirection is what makes the check reproducible. `pnpm test` redirects
 * `$DATA_DIR` to a disposable fixture tree, so a test reading live results would
 * compare the README against a different corpus entirely — which is exactly how
 * the first version of this check came to demand `0.000/0.000` from a README
 * that correctly said `0.333/0.231`.
 *
 * Writing it is a separate command on purpose. A figure reaching the README is a
 * decision, not a side effect of running the pipeline.
 */
export function runNumbersPath(): string {
  return join(repoRoot, 'run-numbers.json');
}

export function readCommittedNumbers(): ReadmeNumbers | null {
  const path = runNumbersPath();
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, 'utf8')) as ReadmeNumbers;
}

export function readmePath(): string {
  return join(repoRoot, 'README.md');
}

export function readReadme(): string {
  return readFileSync(readmePath(), 'utf8');
}

/**
 * The markdown row a README table must contain for one field.
 *
 * Built here rather than matched by regex in the test, so the README's shape and
 * the assertion cannot drift into two different ideas of what a row looks like.
 */
export function fieldRow(field: string, precisionRecall: string): string {
  const [precision, recall] = precisionRecall.split('/');
  return `| ${field} | ${precision} | ${recall} |`;
}
