import { errLine, flagNumber, installStreamGuards, outLine, parseArgs } from '../src/meta/cli.ts';
import { ManifestNotSynthetic } from '../src/corpus/manifest.ts';
import { LabelsNotSynthetic } from '../src/golden/labels.ts';
import { generateCorpus } from '../src/synth/generate.ts';

installStreamGuards();

const args = parseArgs();
const count = flagNumber(args, 'count', 24);
const seed = flagNumber(args, 'seed', 1);
const degraded = args.flags.degraded === true;
const overwriteHumanLabels = args.flags['overwrite-human-labels'] === true;
const overwriteHumanCorpus = args.flags['overwrite-human-corpus'] === true;

const result = await generateCorpus({
  count,
  seed,
  degraded,
  overwriteHumanLabels,
  overwriteHumanCorpus,
}).catch((error: unknown) => {
  // R1 and N1: the refusal is the feature. It names the file, the offending
  // value and the flag, and it fires before anything is written — same shape as
  // `pnpm reset`.
  if (!(error instanceof LabelsNotSynthetic) && !(error instanceof ManifestNotSynthetic)) {
    throw error;
  }
  errLine(`${error.name}: ${error.message}`);
  errLine('nothing has been generated and nothing has been deleted.');
  errLine(
    error instanceof LabelsNotSynthetic
      ? 'run `pnpm generate:corpus --overwrite-human-labels` only if those rows exist somewhere else.'
      : 'run `pnpm generate:corpus --overwrite-human-corpus` only if that document list exists ' +
          'somewhere else.',
  );
  process.exit(1);
});

outLine(`corpus is synthetic — ground truth is known by construction, not by human labelling`);
outLine(`clean: ${result.clean}`);
if (degraded) {
  outLine(`degraded: ${result.degraded}`);
  outLine(`adversarial: ${result.adversarial}`);
}
outLine(`written to ${result.corpusDir}`);
