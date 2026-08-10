import { isAbsolute, relative, resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { repoRoot } from '../src/meta/env.ts';

/**
 * `pnpm demo:mini` — the whole pipeline over two documents instead of fifty-one.
 *
 * `pnpm demo` is the artefact's front door and generates the full corpus, which
 * is the right thing when the run is measuring something. It is the wrong thing
 * when the question is "does this backend work at all": a 35B model answering
 * two prompts per document turns a smoke test into a coffee break, and the
 * numbers at the end of a 51-document run are not what anybody was asking about.
 *
 * Two properties make this safe to run at any moment, and both are worth more
 * than the speed:
 *
 * 1. **It never touches the evaluated ground truth.** `$DATA_DIR` and
 *    `$GROUND_TRUTH_DIR` are redirected into `data/mini-demo/` before anything
 *    resolves a path, so the generator rewrites *that* tree's `manifest.json`,
 *    `golden/labels.jsonl` and seal — not the repo's. Same mechanism as R4's
 *    `test-fixtures/` redirection in `vitest.global-setup.ts`, and the same
 *    fail-closed assertion guards it.
 * 2. **It is inside `$DATA_DIR`,** so it is already gitignored and
 *    `pnpm reset --yes` takes it with everything else regenerable.
 *
 * Its metrics are therefore a *sanity check on a sandbox*, never a result. Two
 * documents cannot support a precision figure, and the banner says so.
 */

const MINI_ROOT = resolve(repoRoot, 'data', 'mini-demo');

// Before any import below resolves a path: `repoPaths` reads $GROUND_TRUTH_DIR on
// every access, which is the only reason this redirection works at all.
process.env.DATA_DIR = resolve(MINI_ROOT, 'data');
process.env.GROUND_TRUTH_DIR = MINI_ROOT;

const { errLine, flagNumber, flagString, installStreamGuards, outLine, parseArgs } = await import(
  '../src/meta/cli.ts'
);
const { repoPaths, resolveConfig } = await import('../src/meta/config.ts');
const { ManifestNotSynthetic, readManifest } = await import('../src/corpus/manifest.ts');
const { buildSplits } = await import('../src/corpus/split.ts');
const { fetchCorpus, summaryLine } = await import('../src/corpus/fetch.ts');
const { generateCorpus } = await import('../src/synth/generate.ts');
const { batchSummaryLines, processMany } = await import('../src/extract/batch.ts');
const { selectLlmAdapter } = await import('../src/llm/select.ts');
const { shutdownOcr } = await import('../src/ocr/local.ts');
const { LabelsNotSynthetic, readLabels } = await import('../src/golden/labels.ts');
const { provenanceBanner } = await import('../src/eval/report.ts');
const { runEval } = await import('../src/eval/run.ts');
const { closeRunLogger, createRunLogger } = await import('../src/meta/log.ts');

installStreamGuards();

const args = parseArgs();
const count = flagNumber(args, 'count', 2);
const seed = flagNumber(args, 'seed', 1);
const config = resolveConfig();

/**
 * Fail closed rather than write a single byte outside the sandbox.
 *
 * The generator rewrites the manifest, the labels and the seal wherever
 * `$GROUND_TRUTH_DIR` points. If the redirection above ever stops taking
 * effect — an import that resolves a path too early, a stray `.env` override —
 * this command would quietly regenerate the corpus under evaluation on its way
 * to printing a two-document table. Assert it instead of hoping.
 */
const escaped = Object.entries({
  DATA_DIR: config.dataDir,
  GROUND_TRUTH_DIR: config.groundTruthDir,
  manifest: repoPaths.manifest,
  labels: repoPaths.labels,
  splits: repoPaths.splits,
  seal: repoPaths.seal,
}).filter(([, path]) => {
  const rel = relative(MINI_ROOT, path);
  return rel !== '' && (rel.startsWith('..') || isAbsolute(rel));
});

if (escaped.length > 0) {
  errLine(`refusing to run: ${escaped.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  errLine(`resolved outside ${MINI_ROOT}, and this command generates a corpus.`);
  errLine('nothing has been generated and nothing has been deleted.');
  process.exit(1);
}

const logger = createRunLogger(config);
const step = (n: number, what: string): void => errLine(`[${n}/5] ${what}`);

errLine(`sandbox: ${MINI_ROOT} (gitignored; removed by \`pnpm reset --yes\`)`);

step(1, `generating ${count} synthetic documents at seed ${seed} — clean tier only`);
const generated = await generateCorpus({ count, seed, degraded: false, config }).catch(
  (error: unknown) => {
    if (!(error instanceof LabelsNotSynthetic) && !(error instanceof ManifestNotSynthetic)) {
      throw error;
    }
    // Only reachable if the sandbox itself holds a non-synthetic artefact, which
    // means it has been hand-edited: it is disposable, so say which door to use.
    errLine(`${error.name}: ${error.message}`);
    errLine(`the sandbox at ${MINI_ROOT} is disposable — delete it and run this again.`);
    errLine('nothing has been generated and nothing has been deleted.');
    process.exit(1);
  },
);
errLine(`      ${generated.clean} documents`);

step(2, 'fetching by manifest and verifying hashes');
const manifest = readManifest();
errLine(`      ${summaryLine(await fetchCorpus(manifest, config))}`);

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

const batch = await processMany({
  config,
  manifest,
  adapter: selection.adapter,
  logger,
  onDocument: ({ docId, outcome, ms }) => {
    const decision =
      outcome.result?.gate_decision ?? `no result (${outcome.skippedReason ?? 'unknown'})`;
    errLine(`      ${docId}  ${(ms / 1000).toFixed(1)}s  ${decision}`);
  },
});
await shutdownOcr();
// No `logger.log` call runs after this point in this script.
await closeRunLogger(logger);
for (const line of batchSummaryLines(batch, config.gateThreshold)) errLine(`      ${line}`);
errLine(`      stage log: ${logger.path}`);

step(5, 'evaluating the dev split');
errLine('');

const labels = readLabels();
outLine(provenanceBanner(labels));
outLine(
  `mini demo: ${manifest.documents.length} documents in a sandbox. These are not the ` +
    'repository’s numbers and are far too few to support one — run `pnpm demo` for those.',
);
outLine('');
const code = await runEval({ split: 'dev', sweep: false, labels, trailer: 'stderr' });

errLine('');
errLine(`next: pnpm demo for the full corpus · pnpm reset --yes to clear ${MINI_ROOT}`);
process.exit(code);
