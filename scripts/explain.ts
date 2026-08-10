import { errLine, installStreamGuards, outLine, parseArgs, requireDocId } from '../src/meta/cli.ts';
import { explainLines } from '../src/eval/explain.ts';
import { readAllResults, readResult } from '../src/extract/results.ts';
import { resolveConfig } from '../src/meta/config.ts';

installStreamGuards();

const args = parseArgs();
const config = resolveConfig();

if (args.positionals[0] === undefined) {
  errLine('usage: pnpm explain <doc-id>');
  errLine(`known documents: ${readAllResults(config).length} (run \`pnpm pipeline\` first)`);
  process.exit(1);
}
const docId = requireDocId(args.positionals[0], 'usage: pnpm explain <doc-id>');

const result = readResult(docId, config);
if (result === null) {
  errLine(`no result for ${docId} — run \`pnpm pipeline\` first`);
  process.exit(1);
}

for (const line of explainLines(result)) outLine(line);
