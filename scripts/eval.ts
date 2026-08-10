import {
  errLine,
  flagString,
  installStreamGuards,
  outLine,
  parseArgs,
  requireSplit,
} from '../src/meta/cli.ts';
import { readLabels } from '../src/golden/labels.ts';
import { provenanceBanner } from '../src/eval/report.ts';
import { readSeal, recordSealRead, sealRefusal } from '../src/golden/seal.ts';
import { corpusPaths, isCorpusName } from '../src/meta/config.ts';

installStreamGuards();

const args = parseArgs();
// Validated, not defaulted: an unknown --split would otherwise flow into
// `eval-<split>-<run_id>.json` and write a run record wherever it points.
const split = requireSplit(flagString(args, 'split'), 'dev');
const sweep = args.flags.sweep === true;
const sealFlagPassed = args.flags['i-am-reading-the-seal'] === true;

// R3: which corpus's ground truth to score against. Each carries its own
// labels and its own seal, and locked decision 6 forbids blending them.
const corpus = flagString(args, 'corpus') ?? 'synthetic';
if (!isCorpusName(corpus)) {
  errLine(`unknown corpus "${corpus}" — have synthetic, oparl`);
  process.exit(2);
}
const paths = corpusPaths(corpus);

// The seal guard runs before anything is read, computed or printed.
const seal = readSeal(paths.seal);
const refusal = sealRefusal(split, sealFlagPassed, seal);
if (refusal !== null) {
  errLine(refusal);
  process.exit(2);
}
if (split === 'test' && sealFlagPassed) {
  const updated = recordSealRead(new Date().toISOString(), paths.seal);
  errLine(`seal opened: test_reads is now ${updated.reads}`);
}

// R6.T1: every corpus as its own block, real corpora first, never blended.
// Not a `--corpus` value, because it is the opposite of choosing one.
if (args.flags.all === true) {
  const { renderAllCorpora } = await import('../src/eval/all-corpora.ts');
  for (const line of renderAllCorpora(undefined, split)) outLine(line);
  process.exit(0);
}

// `--ocr-benchmark` is not a split view. It reports engine-vs-engine character
// accuracy on documents this repo did not write, and has no golden label, no
// gate and no deadline anywhere in it — so it prints alone rather than as a
// section of a table about the synthetic corpus (run-2 locked decision 6).
if (args.flags['ocr-benchmark'] === true) {
  const { readOcrBenchmark, benchmarkTable } = await import('../src/eval/ocr-benchmark.ts');
  const record = readOcrBenchmark();
  if (record === null) {
    errLine(
      'no OCR benchmark has been scored yet — run `pnpm fetch:benchmark --set=xfund-de` then `pnpm eval:ocr`.',
    );
    process.exit(1);
  }
  for (const line of benchmarkTable(record)) outLine(line);
  process.exit(0);
}

const labels = readLabels(paths.labels);
outLine(provenanceBanner(labels));
outLine('');

const { runEval } = await import('../src/eval/run.ts');
process.exit(await runEval({ split, sweep, labels, corpus }));
