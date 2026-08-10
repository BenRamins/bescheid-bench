import { installStreamGuards, outLine, parseArgs, requireDocId } from '../src/meta/cli.ts';
import { analyzeDocument, cachePathFor } from '../src/ocr/analyze.ts';
import { shutdownOcr } from '../src/ocr/local.ts';
import { resolveConfig } from '../src/meta/config.ts';

installStreamGuards();

const args = parseArgs();
const docId = requireDocId(args.positionals[0], 'usage: pnpm ocr <doc-id> [--fresh]');

const config = resolveConfig();
const { result, cacheHit } = await analyzeDocument(docId, {
  config,
  fresh: args.flags.fresh === true,
});
await shutdownOcr();

if (cacheHit) outLine('cache hit');
outLine(`${result.doc_id} source=${result.source} pages=${result.pages.length}`);
if (result.failure !== null) {
  outLine(`failure=${result.failure.reason}: ${result.failure.message}`);
} else {
  const chars = result.pages.map((p) => p.text).join('').length;
  const confidence = result.pages.length === 0 ? 0 : result.pages[0]!.confidence;
  // `unavailable` rather than a number: the VLM arm reports no confidence and
  // must not be printed as though it reported zero — R9a.T3.
  outLine(
    `characters=${chars} confidence=${confidence === null ? 'unavailable' : confidence.toFixed(3)}`,
  );
  outLine(`regions=${result.pages.flatMap((p) => p.regions).map((r) => r.kind).join(',')}`);
}
outLine(`cache=${cachePathFor(config, docId)}`);
