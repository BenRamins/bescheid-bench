import { installStreamGuards, outLine, parseArgs, requireDocId } from '../src/meta/cli.ts';
import { analyzeDocument } from '../src/ocr/analyze.ts';
import { shutdownOcr } from '../src/ocr/local.ts';
import { classifyDocument } from '../src/classify/classify.ts';
import { selectLlmAdapter } from '../src/llm/select.ts';
import { resolveConfig } from '../src/meta/config.ts';

installStreamGuards();

const args = parseArgs();
const docId = requireDocId(args.positionals[0], 'usage: pnpm classify <doc-id>');

const config = resolveConfig();
const { result } = await analyzeDocument(docId, { config });
await shutdownOcr();

if (result.failure !== null) {
  // A file OCR could not read has no DocType, and saying so is the answer.
  outLine('unknown');
  outLine(`reason: OCR failed (${result.failure.reason}): ${result.failure.message}`);
  process.exit(0);
}

const selection = await selectLlmAdapter(config);
const classification = await classifyDocument(result, selection.adapter);

// First stdout line is the DocType and nothing else — F4 acceptance criterion 1.
outLine(classification.doctype);
outLine(`reason: ${classification.reason}`);
outLine(`decided_by: ${classification.decided_by}`);
outLine(
  `evidence: remedy=${classification.evidence.remedy_phrase ?? 'none'} ` +
    `authority=${classification.evidence.authority ?? 'none'} ` +
    `pattern=${classification.evidence.authority_pattern ?? 'none'}`,
);
