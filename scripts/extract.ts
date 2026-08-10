import { errLine, installStreamGuards, outLine, parseArgs, requireDocId } from '../src/meta/cli.ts';
import { processDocument } from '../src/extract/pipeline.ts';
import { resultPath } from '../src/extract/results.ts';
import { shutdownOcr } from '../src/ocr/local.ts';
import { resolveConfig } from '../src/meta/config.ts';

installStreamGuards();

const args = parseArgs();
const docId = requireDocId(args.positionals[0], 'usage: pnpm extract <doc-id>');

const config = resolveConfig();
const outcome = await processDocument(docId, { config });
await shutdownOcr();

if (outcome.violation !== null) {
  errLine(`SchemaViolation: ${outcome.violation.message}`);
  errLine('no result file was written');
  process.exit(1);
}

const result = outcome.result!;
outLine(`${result.doc_id} doctype=${result.doctype}`);
if (result.fields === null) {
  outLine(`no fields: ${result.doctype_reason}`);
} else {
  for (const [name, field] of Object.entries(result.fields)) {
    const span = field.source_span === null ? 'no span' : `${field.source_span.start}..${field.source_span.end}`;
    outLine(`${name}=${JSON.stringify(field.value)} confidence=${field.confidence.toFixed(3)} span=${span}`);
  }
}
outLine(
  `provenance: llm=${result.provenance.llm_adapter} mode=${result.provenance.llm_mode} ` +
    `prompt=${result.provenance.prompt_version} repaired=${result.provenance.repaired}`,
);
outLine(`written to ${resultPath(config, docId)}`);
