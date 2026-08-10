import { errLine, flagString, installStreamGuards, outLine, parseArgs } from '../src/meta/cli.ts';
import { readManifest } from '../src/corpus/manifest.ts';
import { batchSummaryLines, processMany } from '../src/extract/batch.ts';
import { selectLlmAdapter } from '../src/llm/select.ts';
import { shutdownOcr } from '../src/ocr/local.ts';
import { corpusPaths, isCorpusName, resolveConfig } from '../src/meta/config.ts';

installStreamGuards();

const args = parseArgs();
const config = resolveConfig();
// R3: the corpus to run over. Each has its own manifest;  is the
// default so every existing invocation is unchanged.
const corpus = flagString(args, 'corpus') ?? 'synthetic';
if (!isCorpusName(corpus)) {
  errLine(`unknown corpus "${corpus}"`);
  process.exit(2);
}
const manifest = readManifest(corpusPaths(corpus).manifest);
const only = args.positionals.length > 0 ? new Set(args.positionals) : null;

const requested = flagString(args, 'adapter') ?? config.llmAdapter;
const selection = await selectLlmAdapter({ ...config, llmAdapter: requested });
if (selection.note !== undefined) errLine(selection.note);
if (selection.fellBack) {
  errLine(
    `no live \`${requested}\` backend — F5.S1's fallback selected FixtureAdapter. ` +
      'Extraction quality is unmeasured for this run.',
  );
}

const rows = manifest.documents.filter((row) => only === null || only.has(row.doc_id));

const batch = await processMany({
  config,
  manifest,
  adapter: selection.adapter,
  rows,
  onDocument: ({ docId, outcome }) => {
    if (outcome.result !== null) {
      outLine(
        `${docId} doctype=${outcome.result.doctype} deadline=${outcome.result.deadline_end ?? 'unresolved'}`,
      );
      return;
    }
    // Named separately, because they are different facts: one is the model
    // failing this document, the other is the model not being reachable at all.
    if (outcome.unavailable !== null) {
      errLine(`LlmUnavailable ${docId}: ${outcome.unavailable.message}`);
      return;
    }
    errLine(`SchemaViolation ${docId}: ${outcome.violation?.message ?? 'unknown'}`);
  },
});

await shutdownOcr();

for (const line of batchSummaryLines(batch, config.gateThreshold)) outLine(line);
for (const docId of batch.skipped) errLine(`not attempted: ${docId}`);

// A run the breaker stopped is not a run that succeeded, and a caller piping
// this into anything downstream has to be able to tell without reading prose.
process.exit(batch.stoppedAfter === null ? 0 : 1);
