import { errLine, flagString, installStreamGuards, outLine, parseArgs } from '../src/meta/cli.ts';
import { readManifest } from '../src/corpus/manifest.ts';
import { assignSplit } from '../src/corpus/split.ts';
import { selectLlmAdapter } from '../src/llm/select.ts';
import { processDocument } from '../src/extract/pipeline.ts';
import { readAllResults } from '../src/extract/results.ts';
import { shutdownOcr } from '../src/ocr/local.ts';
import { analyzeDocument } from '../src/ocr/analyze.ts';
import { ocrText } from '../src/ocr/types.ts';
import { REMEDY_HEADING } from '../src/ocr/regions.ts';
import { matchVorlage } from '../src/classify/classify.ts';
import { corpusPaths, resolveConfig } from '../src/meta/config.ts';
import {
  buildNoVorlageRun,
  renderNoVorlageReport,
  renderWorkedExample,
  writeNoVorlageRun,
  type Margin,
} from '../src/eval/no-vorlage.ts';
import type { PipelineResult } from '../src/contracts/result.ts';

installStreamGuards();

/**
 * `pnpm oparl:no-vorlage` — V2.T1.
 *
 * The same OParl corpus, the same OCR cache, the same prompt, the same gate —
 * with `kommunale_vorlage` removed from the classifier's enum and from the
 * constrained-decoding grammar. Every refusal now has to be reached by reading
 * the page.
 *
 * Writes to `$DATA_DIR/runs/<run_id>/` and never to `$DATA_DIR/results/`. The
 * pipeline's own results stay the repo's headline; this is a second result set
 * beside them, which is what makes the two comparable at all.
 */

const config = resolveConfig();
const args = parseArgs();

/**
 * Every document by default, not the dev split — and **no label is read**.
 *
 * The claim under test is run 2's "all 23 are classified `kommunale_vorlage` and
 * held", which was itself computed without ground truth: a DocType count needs
 * the page, not the label. Restricting this to the dev split would answer a
 * different question from the one the README asks, and reading the test labels
 * to answer the right one would open a seal. Neither is necessary — the seal
 * guards *labels*, and this run never opens the labels file at all.
 *
 * `--split=dev` narrows it, for a reader who wants the two splits separated.
 */
const split = flagString(args, 'split') ?? 'all';

const manifest = readManifest(corpusPaths('oparl').manifest);
// `assignSplit` is the pure hash of the doc id — the same function that assigned
// the split in the first place. Filtering through it rather than through the
// labels file means this command never opens `golden/labels.oparl.jsonl`, so
// there is no version of it that could touch a seal.
const rows =
  split === 'all'
    ? manifest.documents
    : manifest.documents.filter((row) => assignSplit(row.doc_id) === split);

if (rows.length === 0) {
  errLine(`no OParl documents in the ${split} split — run \`pnpm fetch:oparl\` first.`);
  process.exit(1);
}

const selection = await selectLlmAdapter(config);
if (selection.note !== undefined) errLine(selection.note);
if (selection.fellBack) {
  // Stated loudly rather than footnoted. This run's entire claim is about what a
  // model does with real documents; a fixture answering instead measures nothing.
  errLine(
    'REFUSING: no live LLM backend, so the fixture adapter would answer. A classification ' +
      'experiment run against fixtures is not evidence about real documents.',
  );
  process.exit(1);
}

errLine(`running ${rows.length} OParl documents with kommunale_vorlage disabled…`);

const results: PipelineResult[] = [];
const margin: Margin = {
  remedy_heading: 0,
  remedy_phrase: 0,
  bare_rechtsbehelf: 0,
  vorlage_marker: 0,
};
let unprocessed = 0;
for (const [index, row] of rows.entries()) {
  // Same cached OCR the pipeline call below reads — a cache hit, no second
  // recognition pass. Measured here rather than left to a reader with grep,
  // because "23/23 refused" and "23/23 nowhere near the boundary" are the same
  // run and only one of them is quotable on its own.
  const { result: ocr } = await analyzeDocument(row.doc_id, { config, manifest });
  const text = ocrText(ocr);
  if (REMEDY_HEADING.test(text)) margin.remedy_heading += 1;
  if (/\bEinspruch\b/i.test(text) || /\bWiderspruch\b/i.test(text)) margin.remedy_phrase += 1;
  if (/rechtsbehelf/i.test(text)) margin.bare_rechtsbehelf += 1;
  if (matchVorlage(text) !== null) margin.vorlage_marker += 1;

  const outcome = await processDocument(row.doc_id, {
    config,
    manifest,
    adapter: selection.adapter,
    classify: { outOfDomain: false },
    dryRun: true,
  });
  if (outcome.result === null) {
    unprocessed += 1;
    errLine(`  no result for ${row.doc_id}: ${outcome.skippedReason ?? 'unknown'}`);
  } else {
    results.push(outcome.result);
  }
  errLine(`  [${index + 1}/${rows.length}] ${row.doc_id} → ${outcome.result?.doctype ?? 'none'}`);
}

await shutdownOcr();

// The baseline is the run *with* the enum, read off disk — so the comparison is
// against what this repo actually published, not against a re-derivation of it.
const baseline = new Map(readAllResults(config).map((result) => [result.doc_id, result]));

const run = buildNoVorlageRun({
  corpus: 'oparl',
  split,
  ranAt: new Date().toISOString(),
  results,
  baseline,
  unprocessed,
  margin,
  config,
});

const dir = writeNoVorlageRun(run, results, config);

for (const line of renderNoVorlageReport(run)) outLine(line);

// At least one worked example, whatever the outcome — a misclassified document
// if there is one, else the first refusal, so the report is never a bare count.
const example =
  run.documents.find(
    (doc) => doc.doctype === 'grundsteuer_messbetrag' || doc.doctype === 'kommunal_gebuehren',
  ) ?? run.documents[0];
if (example !== undefined) {
  outLine('');
  outLine('## Worked example');
  outLine('');
  for (const line of renderWorkedExample(example)) outLine(line);
}

errLine('');
errLine(`run record: ${dir}`);
