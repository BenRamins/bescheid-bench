import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import {
  availableXfundPages,
  benchmarkImagePath,
  XFUND_RELEASE_TAG,
  type BenchmarkPage,
} from '../corpus/benchmark.ts';
import { dataPaths, resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { analyzeDocument, readCachedOcr } from '../ocr/analyze.ts';
import { sha256Of } from '../ocr/local.ts';
import { ocrText, type OcrAdapter } from '../ocr/types.ts';
import { bestValueMatch, characterMatch } from '../synth/probe.ts';

/**
 * Character-level OCR accuracy on real German scans — R2.T2, extended by R9b.T1.
 *
 * The first figure in this repo measured against text nobody here wrote. That is
 * the entire value of it, and it is worth being precise about what it does and
 * does not say.
 *
 * **The metric.** XFUND publishes each annotated region's string, not a page
 * transcription. So a page's score is the length-weighted mean, over its
 * regions, of the best character-level match that region's text achieves
 * *anywhere* in the engine's output. Two consequences, both deliberate:
 *
 * - **Reading unannotated material costs nothing.** A page's headers, form
 *   furniture and boilerplate are often outside XFUND's annotation, and an
 *   engine that reads them correctly should not be punished for it. A
 *   whole-page edit distance would charge every one of those characters as an
 *   insertion and drive both engines toward zero, which would compare nothing.
 * - **Reading annotated material wrongly costs everything.** The region is
 *   scored on its best available alignment; if the characters are not in the
 *   output in any form, the region scores 0.
 *
 * **Length weighting** rather than a flat mean over regions: XFUND pages carry
 * many one-word field labels and a few long paragraphs, and an unweighted mean
 * would let a page's score be decided by how many checkbox captions it has.
 *
 * The metric is *identical across engines* — that is R9b.T1's requirement, and
 * it is the only property that makes the A/B table mean anything. Both engines
 * also read the same pixels: see `src/ocr/page-image.ts` for the cap that forces
 * that and why.
 */

export const OcrBenchmarkEngineSchema = z.object({
  /** The `OcrAdapter` name — `local` or `vlm`. Both locally executed. */
  engine: z.string(),
  /** Pages actually scored. Never the number requested. */
  n: z.number().int().nonnegative(),
  /** Length-weighted mean region accuracy, 0..1. */
  accuracy: z.number().min(0).max(1),
  /** Pages the engine could not read at all, counted as 0 and named. */
  failed: z.number().int().nonnegative(),
  /** Mean seconds per page, so a reader can weigh accuracy against cost. */
  seconds_per_page: z.number().nonnegative(),
});

export const OcrBenchmarkRecordSchema = z.object({
  corpus: z.literal('xfund-de'),
  /** Where the ground truth came from. Never this repo. */
  provenance: z.literal('third-party-annotations'),
  source: z.string(),
  release: z.string(),
  metric: z.string(),
  scored_at: z.string(),
  engines: z.array(OcrBenchmarkEngineSchema),
});

export type OcrBenchmarkEngine = z.infer<typeof OcrBenchmarkEngineSchema>;
export type OcrBenchmarkRecord = z.infer<typeof OcrBenchmarkRecordSchema>;

export const OCR_BENCHMARK_METRIC =
  'length-weighted mean, over each page’s annotated regions, of the best ' +
  'character-level match that region achieves anywhere in the engine’s output';

export function ocrBenchmarkPath(config: ResolvedConfig = resolveConfig()): string {
  // The name lives in `dataPaths` — A3.3. `scripts/reset.ts` has to preserve
  // this file, and it may not learn the name by importing this module: that
  // would pull tesseract and the benchmark reader into a delete script.
  return dataPaths(config).ocrBenchmark;
}

export function readOcrBenchmark(
  config: ResolvedConfig = resolveConfig(),
): OcrBenchmarkRecord | null {
  const path = ocrBenchmarkPath(config);
  if (!existsSync(path)) return null;
  const parsed = OcrBenchmarkRecordSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  return parsed.success ? parsed.data : null;
}

/**
 * One page's accuracy against its published annotations.
 *
 * Exported so the metric can be tested on strings, without an OCR engine or a
 * 274 MB archive anywhere near it.
 */
export function scorePage(regions: readonly string[], recovered: string): number {
  const scored = regions.map((region) => region.trim()).filter((region) => region !== '');
  if (scored.length === 0) return recovered.trim() === '' ? 1 : 0;

  let weighted = 0;
  let total = 0;
  for (const region of scored) {
    const weight = region.length;
    total += weight;
    // `bestValueMatch` for a short region — the annotation is a fragment that
    // may appear anywhere in a page transcription. `characterMatch` for a long
    // one, where the fragment *is* most of the page and the sliding search
    // would cost O(pageLen × regionLen²) for an answer the direct comparison
    // already gives.
    weighted +=
      weight * (weight <= 120 ? bestValueMatch(region, recovered) : characterMatch(region, recovered));
  }
  return total === 0 ? 0 : weighted / total;
}

/** The regions of one benchmark page, as the annotators wrote them. */
export function regionsOf(page: BenchmarkPage): string[] {
  return page.text.split('\n');
}

export interface ScoreEngineOptions {
  config?: ResolvedConfig;
  /** Injected so a test can score without an engine; production passes none. */
  adapter?: OcrAdapter;
  pages?: readonly BenchmarkPage[];
  /** Stop after this many pages. Used to report an honest partial n, never to hide one. */
  limit?: number;
  onPage?: (docId: string, accuracy: number, index: number, total: number) => void;
}

/**
 * Score one engine over the benchmark, reading **that engine's** OCR cache.
 *
 * The cache namespace is taken from the engine name, not from whichever adapter
 * `resolveConfig()` happens to select. That distinction is not pedantry: the
 * first version of this function let `analyzeDocument` pick the adapter, so
 * scoring `vlm` on a machine configured `OCR_ADAPTER=local` read the *tesseract*
 * cache and reported two engines with byte-identical per-page scores — a
 * comparison that looked real, agreed to three decimal places, and compared one
 * engine with itself.
 *
 * The vision arm is only ever read from cache: the model is not loaded in phase
 * B and must not need to be. A page missing from it is counted as a failure and
 * named, never skipped — an engine must not be able to raise its own accuracy by
 * producing less.
 */
export async function scoreEngine(
  engine: string,
  options: ScoreEngineOptions = {},
): Promise<OcrBenchmarkEngine> {
  const config = options.config ?? resolveConfig();
  const all = options.pages ?? availableXfundPages(config);
  const pages = options.limit === undefined ? all : all.slice(0, options.limit);

  let weighted = 0;
  let scored = 0;
  let failed = 0;
  const startedAt = Date.now();

  for (const [index, page] of pages.entries()) {
    const docId = `xfund-de-${page.id}`;
    const path = benchmarkImagePath(page.image, config);
    const digest = existsSync(path) ? sha256Of(new Uint8Array(readFileSync(path))) : '';

    // The engine's own namespace, by name.
    let result = readCachedOcr(config, docId, digest, engine);

    if (result === null && options.adapter !== undefined) {
      result = (await analyzeDocument(docId, { config, path, adapter: options.adapter })).result;
    }

    if (result === null) {
      // Nothing cached and no adapter to fill it. Counted, not dropped.
      failed += 1;
      scored += 1;
      options.onPage?.(docId, 0, index, pages.length);
      continue;
    }

    // A page the engine could not read scores 0 rather than being dropped.
    const accuracy = result.failure !== null ? 0 : scorePage(regionsOf(page), ocrText(result));
    if (result.failure !== null) failed += 1;
    weighted += accuracy;
    scored += 1;
    options.onPage?.(docId, accuracy, index, pages.length);
  }

  const seconds = (Date.now() - startedAt) / 1000;
  return {
    engine,
    n: scored,
    accuracy: scored === 0 ? 0 : weighted / scored,
    failed,
    seconds_per_page: scored === 0 ? 0 : seconds / scored,
  };
}

export function writeOcrBenchmark(
  engines: readonly OcrBenchmarkEngine[],
  config: ResolvedConfig = resolveConfig(),
  scoredAt: string = new Date().toISOString(),
): OcrBenchmarkRecord {
  const record: OcrBenchmarkRecord = {
    corpus: 'xfund-de',
    provenance: 'third-party-annotations',
    source: 'https://github.com/doc-analysis/XFUND',
    release: XFUND_RELEASE_TAG,
    metric: OCR_BENCHMARK_METRIC,
    scored_at: scoredAt,
    engines: [...engines],
  };
  mkdirSync(dataPaths(config).results, { recursive: true });
  writeFileSync(ocrBenchmarkPath(config), JSON.stringify(record, null, 2) + '\n', 'utf8');
  return record;
}

/**
 * The provenance banner — run-2 locked decision 6.
 *
 * Every number this repo prints names its corpus on the first line. This one
 * says outright that the ground truth is someone else's, because that is the
 * whole reason the row exists.
 */
export function benchmarkBanner(record: OcrBenchmarkRecord): string {
  return (
    `XFUND-DE ${record.release} — real scanned German documents, ` +
    `ground truth from the publisher’s own annotations (${record.source}). ` +
    `n=${record.engines[0]?.n ?? 0} pages.`
  );
}

/** The A/B table — R9b.T1. One row per engine, identical n and identical metric. */
export function benchmarkTable(record: OcrBenchmarkRecord): string[] {
  const lines = [benchmarkBanner(record), `metric: ${record.metric}`, ''];
  lines.push('| engine | corpus | n | accuracy | failed | s/page |');
  lines.push('|---|---|---|---|---|---|');
  for (const engine of record.engines) {
    lines.push(
      `| ${engine.engine} | xfund-de | ${engine.n} | ${engine.accuracy.toFixed(3)} | ` +
        `${engine.failed} | ${engine.seconds_per_page.toFixed(1)} |`,
    );
  }
  return lines;
}
