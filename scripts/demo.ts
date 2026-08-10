import {
  errLine,
  flagNumber,
  flagString,
  installStreamGuards,
  outLine,
  parseArgs,
} from '../src/meta/cli.ts';
import { batchSummaryLines, processMany } from '../src/extract/batch.ts';
import { ManifestNotSynthetic, readManifest } from '../src/corpus/manifest.ts';
import { buildSplits } from '../src/corpus/split.ts';
import { fetchCorpus, summaryLine } from '../src/corpus/fetch.ts';
import { generateCorpus } from '../src/synth/generate.ts';
import { selectLlmAdapter } from '../src/llm/select.ts';
import { shutdownOcr } from '../src/ocr/local.ts';
import { LabelsNotSynthetic, readLabels } from '../src/golden/labels.ts';
import { provenanceBanner } from '../src/eval/report.ts';
import { runEval } from '../src/eval/run.ts';
import { closeRunLogger, createRunLogger } from '../src/meta/log.ts';
import { repoPaths, resolveConfig } from '../src/meta/config.ts';
import { mkdirSync, writeFileSync } from 'node:fs';

/**
 * `pnpm demo` — F9 spec rule 1.
 *
 * generate → fetch → assign → pipeline → eval, ending on the metrics table.
 * Minute one of reading this repo should be a number, not a blank screen.
 *
 * Progress goes to stderr; stdout carries the provenance banner and, last, the
 * table — so `pnpm demo | tail -n 6` is the whole story.
 */

installStreamGuards();

const args = parseArgs();
const count = flagNumber(args, 'count', 24);
const seed = flagNumber(args, 'seed', 1);
const config = resolveConfig();
const logger = createRunLogger(config);

const step = (n: number, what: string): void => errLine(`[${n}/5] ${what}`);

step(1, `generating ${count} synthetic documents at seed ${seed} (plus degraded and adversarial tiers)`);
const overwriteHumanLabels = args.flags['overwrite-human-labels'] === true;
const overwriteHumanCorpus = args.flags['overwrite-human-corpus'] === true;
const generated = await generateCorpus({
  count,
  seed,
  degraded: true,
  config,
  overwriteHumanLabels,
  overwriteHumanCorpus,
}).catch((error: unknown) => {
  // R1 and N1: the demo regenerates the corpus, so on a repo holding a real one
  // it is the wrong command — not a command that needs forcing. N1 is why the
  // manifest is asked as well as the labels: a curated document list is human
  // work from the moment it is written, and labelling starts later.
  if (!(error instanceof LabelsNotSynthetic) && !(error instanceof ManifestNotSynthetic)) {
    throw error;
  }
  errLine(`${error.name}: ${error.message}`);
  errLine('nothing has been generated and nothing has been deleted.');
  errLine(
    'on a real corpus the demo is the wrong entry point: run `pnpm fetch:corpus`, `pnpm pipeline` ' +
      'and then `pnpm eval --split=dev` against the ground truth you already have.',
  );
  process.exit(1);
});
errLine(
  `      ${generated.clean} clean, ${generated.degraded} degraded, ${generated.adversarial} adversarial`,
);

step(2, 'fetching the corpus by manifest and verifying hashes');
const manifest = readManifest();
const fetched = await fetchCorpus(manifest, config);
errLine(`      ${summaryLine(fetched)}`);

step(3, 'assigning splits');
const splits = buildSplits(manifest.documents.map((row) => row.doc_id));
mkdirSync(repoPaths.goldenDir, { recursive: true });
writeFileSync(repoPaths.splits, JSON.stringify(splits, null, 2) + '\n', 'utf8');
errLine(`      dev: ${splits.counts.dev}, test: ${splits.counts.test}`);

step(4, 'running the pipeline');
const requested = flagString(args, 'adapter') ?? config.llmAdapter;
const selection = await selectLlmAdapter({ ...config, llmAdapter: requested });
if (selection.note !== undefined) errLine(`      ${selection.note}`);
if (selection.fellBack) {
  errLine(
    `      no live \`${requested}\` backend — F5.S1's fallback selected FixtureAdapter. ` +
      'Extraction quality is unmeasured for this run.',
  );
}
const batch = await processMany({ config, manifest, adapter: selection.adapter, logger });
await shutdownOcr();
// No `logger.log` call runs after this point in this script.
await closeRunLogger(logger);
for (const line of batchSummaryLines(batch, config.gateThreshold)) errLine(`      ${line}`);
errLine(`      stage log: ${logger.path}`);

step(5, 'evaluating the dev split');
errLine('');

const labels = readLabels();
outLine(provenanceBanner(labels));
outLine('');
const code = await runEval({ split: 'dev', sweep: false, labels, trailer: 'stderr' });

errLine('');
errLine('next: pnpm eval --sweep · pnpm explain <doc-id> · pnpm queue');
process.exit(code);
