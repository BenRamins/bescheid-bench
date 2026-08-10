import { errLine, flagString, installStreamGuards, outLine, parseArgs } from '../src/meta/cli.ts';
import { formatCounts, validateGolden } from '../src/golden/validate.ts';
import { SPLITS, type Split } from '../src/contracts/label.ts';
import { readRawLabelLines } from '../src/golden/labels.ts';
import { readManifest } from '../src/corpus/manifest.ts';
import { renderValidityReport } from '../src/golden/validity.ts';
import { corpusPaths, isCorpusName } from '../src/meta/config.ts';

installStreamGuards();

const args = parseArgs();
const requested = args.flags.split;
const split =
  typeof requested === 'string' && (SPLITS as readonly string[]).includes(requested)
    ? (requested as Split)
    : undefined;

// R3: each corpus validates its own ground truth. Defaulting to the synthetic
// one keeps every existing invocation byte-identical.
const corpusFlag = flagString(args, 'corpus') ?? 'synthetic';
if (!isCorpusName(corpusFlag)) {
  errLine(`unknown corpus "${corpusFlag}"`);
  process.exit(2);
}
const paths = corpusPaths(corpusFlag);
const report = validateGolden(readRawLabelLines(paths.labels), readManifest(paths.manifest));

// The provenance of the labels being validated, so no count is read as human work.
const provenances = [...new Set(report.labels.map((l) => l.provenance))].sort();
outLine(
  `ground truth provenance: ${provenances.length > 0 ? provenances.join(' + ') : 'none'} — ` +
    `${report.total} labelled documents`,
);
outLine(formatCounts(report.counts));

if (split !== undefined) {
  outLine(`${split} split: ${report.counts[split]} documents`);
}

if (report.deadlineUnlabelled > 0) {
  outLine(
    `deadline unlabelled: ${report.deadlineUnlabelled} of ${report.total} rows — the three field ` +
      'metrics are still valid; the deadline column is not.',
  );
}

// V1.T1 — validity, not just coverage. Printed for **every** corpus rather than
// only the one being validated: the failure this fixes is a field whose ground
// truth measures something else, and a reader checking one corpus is exactly the
// reader who never learns that another corpus has the same problem.
outLine('');
for (const line of renderValidityReport()) outLine(line);

for (const violation of report.violations) errLine(`violation: ${violation}`);

if (!report.ok) {
  errLine(`${paths.labels} failed validation with ${report.violations.length} violation(s)`);
  process.exit(1);
}
