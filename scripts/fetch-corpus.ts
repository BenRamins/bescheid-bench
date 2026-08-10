import { errLine, installStreamGuards, outLine } from '../src/meta/cli.ts';
import { fetchCorpus, summaryLine, HashMismatchError, SourceUnreachableError } from '../src/corpus/fetch.ts';
import { readManifest } from '../src/corpus/manifest.ts';
import { resolveConfig } from '../src/meta/config.ts';

installStreamGuards();

const config = resolveConfig();
const manifest = readManifest();

try {
  const report = await fetchCorpus(manifest, config, (line) => {
    outLine(`${line.outcome} ${line.docId} ${line.sha256.slice(0, 12)}`);
  });
  outLine(summaryLine(report));
} catch (error) {
  if (error instanceof HashMismatchError || error instanceof SourceUnreachableError) {
    errLine(`${error.name}: ${error.message}`);
    process.exit(1);
  }
  throw error;
}
