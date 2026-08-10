import { errLine, flagString, installStreamGuards, outLine, parseArgs } from '../src/meta/cli.ts';
import {
  benchmarkDir,
  benchmarkIsCached,
  extractBenchmarkImages,
  availableXfundPages,
} from '../src/corpus/benchmark.ts';
import { benchmarkTable, scoreEngine, writeOcrBenchmark } from '../src/eval/ocr-benchmark.ts';
import { resolveConfig } from '../src/meta/config.ts';
import { LocalOcrAdapter, shutdownOcr } from '../src/ocr/local.ts';
import type { OcrBenchmarkEngine } from '../src/eval/ocr-benchmark.ts';

installStreamGuards();

/**
 * `pnpm eval:ocr` — R2.T2 and R9b.T1.
 *
 * Scores one or both OCR engines against XFUND-DE's published annotations and
 * writes `data/results/ocr-benchmark-xfund-de.json`.
 *
 * `--engine=local` reads with tesseract, calling it where the cache is cold.
 * `--engine=vlm` **reads from the phase-A cache only** and never calls a model:
 * the vision model is not loaded in phase B and must not need to be. A page the
 * cache is missing is scored as a failure and counted, not skipped, because an
 * engine must not be able to raise its own accuracy by producing less.
 */

const args = parseArgs();
const config = resolveConfig();

if (!benchmarkIsCached('xfund-de', config)) {
  errLine(
    `the XFUND-DE archive is not in ${benchmarkDir('xfund-de', config)} — ` +
      'run `pnpm fetch:benchmark --set=xfund-de` first.',
  );
  process.exit(1);
}

extractBenchmarkImages(config);
const pages = availableXfundPages(config);
if (pages.length === 0) {
  errLine('no XFUND-DE pages with an image on disk; nothing to score.');
  process.exit(1);
}

const requested = (flagString(args, 'engine') ?? 'local,vlm').split(',').map((s) => s.trim());
const limit = flagString(args, 'limit');

outLine(`scoring ${requested.join(' and ')} over ${pages.length} XFUND-DE page(s)`);

const engines: OcrBenchmarkEngine[] = [];
for (const engine of requested) {
  // `local` gets a live adapter so a cold cache is filled. `vlm` gets none, so
  // `analyzeDocument` serves from `cache/ocr-vlm/` and a missing page surfaces
  // as a failure rather than silently loading a 35B model in phase B.
  const adapter = engine === 'local' ? new LocalOcrAdapter(config.repoRoot, 1) : undefined;
  const scored = await scoreEngine(engine, {
    config,
    pages,
    ...(adapter === undefined ? {} : { adapter }),
    ...(limit === undefined ? {} : { limit: Number.parseInt(limit, 10) }),
    onPage: (docId, accuracy, index, total) => {
      if (index % 20 === 0 || index === total - 1) {
        errLine(`  [${engine}] ${index + 1}/${total} ${docId} ${accuracy.toFixed(3)}`);
      }
    },
  });
  engines.push(scored);
  outLine(
    `${engine}: n=${scored.n} accuracy=${scored.accuracy.toFixed(3)} ` +
      `failed=${scored.failed} ${scored.seconds_per_page.toFixed(1)}s/page`,
  );
}

await shutdownOcr();

const record = writeOcrBenchmark(engines, config);
outLine('');
for (const line of benchmarkTable(record)) outLine(line);
