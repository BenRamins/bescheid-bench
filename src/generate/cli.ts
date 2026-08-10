import { readManifest } from '../corpus/manifest.ts';
import { readAllResults } from '../extract/results.ts';
import { rubricLines, scoreAll } from '../eval/rubric.ts';
import { selectLlmAdapter } from '../llm/select.ts';
import { errLine, flagNumber, flagString, installStreamGuards, outLine, parseArgs } from '../meta/cli.ts';
import { resolveConfig } from '../meta/config.ts';
import { analyzeDocument } from '../ocr/analyze.ts';
import { ocrText } from '../ocr/types.ts';
import { shutdownOcr } from '../ocr/local.ts';
import { generateAll, runSummaryLines, toRubricInput } from './run.ts';
import { generatedDir, readAllGenerated } from './store.ts';

/**
 * `pnpm generate` — generate, store, and score the rubric.
 *
 * It was `npx tsx src/generate/cli.ts` until A2.5, because the feature's change
 * fence excluded `package.json`. That fence is gone and the entry point is a
 * script like every other command the README names; a README that tells a
 * reader to reach past the package manager for one command out of twenty-odd is
 * documenting a constraint that no longer exists.
 *
 * What has not changed is the reason it is **not on the `pnpm demo` path**:
 * generation is downstream of every number this repo reports and must not be
 * able to move one, so the metrics run is the same run it always was, whether
 * or not anyone has generated anything.
 *
 * Flags: `--doc=<id>` for one document, `--limit=<n>` for the first n,
 * `--split=dev` to stay off the seal (the default — the test split is never
 * read here, and this command has no reason to be the first thing that does),
 * and `--score-only` to re-score what is already stored without asking a model
 * anything. That last one is what makes the README's rubric figures checkable:
 * reproducing them otherwise costs a ten-minute generation pass, and a number
 * nobody can afford to re-derive is a number nobody checks.
 *
 * Progress goes to stderr; stdout carries the rubric table alone.
 */

installStreamGuards();

const args = parseArgs();
const config = resolveConfig();
const only = flagString(args, 'doc');
const split = flagString(args, 'split') ?? 'dev';
const limit = flagNumber(args, 'limit', Number.POSITIVE_INFINITY);

if (args.flags['score-only'] === true) {
  const stored = readAllGenerated(config);
  errLine(`scoring ${stored.length} stored document(s) from ${generatedDir(config)}`);
  errLine('');
  for (const line of rubricLines(scoreAll(stored.map(toRubricInput)))) outLine(line);
  process.exit(0);
}

const manifest = readManifest();
const all = readAllResults(config);
if (all.length === 0) {
  errLine(`no results in ${config.dataDir} — run \`pnpm pipeline\` first.`);
  process.exit(1);
}

const selected = all
  .filter((result) => (only === undefined ? result.split === split : result.doc_id === only))
  .slice(0, Number.isFinite(limit) ? limit : undefined);

if (selected.length === 0) {
  errLine(only === undefined ? `no results in split ${split}` : `no result for ${only}`);
  process.exit(1);
}

const admitted = selected.filter((result) => result.gate_decision === 'auto').length;
errLine(
  `[1/2] generating for ${admitted} of ${selected.length} results — the rest were held by the gate`,
);

const selection = await selectLlmAdapter(config);
if (selection.note !== undefined) errLine(`      ${selection.note}`);
if (selection.fellBack) {
  errLine(
    '      no live backend — FixtureAdapter selected. Generated text will be a recorded or ' +
      'derived answer, not a model one, and is not evidence of generation quality.',
  );
}

const summary = await generateAll({
  results: selected,
  adapter: selection.adapter,
  config,
  pageTextFor: async (docId) => {
    const { result } = await analyzeDocument(docId, { config, manifest });
    return ocrText(result);
  },
  onOutcome: (outcome) => {
    if (outcome.status === 'generated') errLine(`      ${outcome.document.doc_id} generated`);
    else if (outcome.status === 'failed') errLine(`      ${outcome.doc_id} failed: ${outcome.reason}`);
  },
});
await shutdownOcr();

for (const line of runSummaryLines(summary)) errLine(`      ${line}`);
errLine(`      written to ${generatedDir(config)}`);
errLine('');
errLine('[2/2] scoring the rubric');
errLine('');

for (const line of rubricLines(scoreAll(summary.generated.map(toRubricInput)))) outLine(line);
process.exit(0);
