import { errLine, installStreamGuards, outLine } from '../src/meta/cli.ts';
import { readManifest } from '../src/corpus/manifest.ts';
import { readLabels } from '../src/golden/labels.ts';
import { selectLlmAdapter } from '../src/llm/select.ts';
import { evaluateSplit } from '../src/eval/metrics.ts';
import { renderMetricsTable } from '../src/eval/table.ts';
import { benchmarkTable, readOcrBenchmark } from '../src/eval/ocr-benchmark.ts';
import { resolveConfig } from '../src/meta/config.ts';
import { processDocument } from '../src/extract/pipeline.ts';
import { LocalOcrAdapter, shutdownOcr } from '../src/ocr/local.ts';
import { LazyVlmAdapter } from '../src/ocr/vlm.ts';
import type { PipelineResult } from '../src/contracts/result.ts';
import type { OcrAdapter } from '../src/ocr/types.ts';

installStreamGuards();

/**
 * `pnpm eval:ocr-ab` — R9b.T2.
 *
 * Runs the **same extraction pipeline** over the degraded tier twice: once on
 * the tesseract cache, once on the vision model's. Identical n, identical match
 * rules, identical prompt — the only thing that differs is which engine read the
 * page, which is the only way to attribute a difference in field metrics to the
 * OCR rather than to anything downstream of it.
 *
 * Neither pass writes a result file. Overwriting `data/results/` with one arm's
 * output would leave whichever ran last standing as "the" result for every other
 * surface in the repo.
 *
 * The vision arm reads `cache/ocr-vlm/` and never loads a model: phase B runs
 * with the vision model unloaded, by design.
 */

const config = resolveConfig();
const manifest = readManifest();
const labels = readLabels();
const selection = await selectLlmAdapter(config);
if (selection.note !== undefined) errLine(selection.note);

const degraded = manifest.documents.filter((row) => row.tier === 'degraded');
if (degraded.length === 0) {
  errLine('no degraded-tier documents in the manifest; nothing to compare.');
  process.exit(1);
}

async function runArm(engine: string, ocrAdapter: OcrAdapter): Promise<PipelineResult[]> {
  const results: PipelineResult[] = [];
  for (const [index, row] of degraded.entries()) {
    const outcome = await processDocument(row.doc_id, {
      config,
      manifest,
      adapter: selection.adapter,
      ocrAdapter,
      dryRun: true,
    });
    if (outcome.result !== null) results.push(outcome.result);
    if (index % 8 === 0) errLine(`  [${engine}] ${index + 1}/${degraded.length}`);
  }
  return results;
}

outLine(`OCR A/B over the degraded tier — n=${degraded.length}, identical prompt and match rules`);
outLine('the only difference between the two blocks is which engine read the page');
outLine('');

const arms: { engine: string; results: PipelineResult[] }[] = [
  { engine: 'local (tesseract)', results: await runArm('local', new LocalOcrAdapter(config.repoRoot, 1)) },
  { engine: 'vlm (vision model)', results: await runArm('vlm', new LazyVlmAdapter(config)) },
];

await shutdownOcr();

for (const arm of arms) {
  const report = evaluateSplit(labels, arm.results, 'dev');
  outLine('');
  outLine(`### OCR engine: ${arm.engine}`);
  outLine(
    `degraded tier, dev split — ${report.counts.documents} documents, ` +
      `${report.counts.auto} auto, ${report.counts.needs_review} needs_review`,
  );
  outLine('');
  for (const line of renderMetricsTable(report)) outLine(line);
}

const benchmark = readOcrBenchmark(config);
if (benchmark !== null) {
  outLine('');
  outLine('### Character accuracy on real scans (XFUND-DE), for the same two engines');
  outLine('');
  for (const line of benchmarkTable(benchmark)) outLine(line);
}
