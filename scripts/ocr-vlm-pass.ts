import { existsSync } from 'node:fs';
import { errLine, installStreamGuards, outLine } from '../src/meta/cli.ts';
import { readManifest } from '../src/corpus/manifest.ts';
import {
  availableXfundPages,
  benchmarkImagePath,
  extractBenchmarkImages,
} from '../src/corpus/benchmark.ts';
import { ensureModel } from '../src/llm/ensure-model.ts';
import { resolveConfig } from '../src/meta/config.ts';
import { analyzeDocument, documentPath } from '../src/ocr/analyze.ts';
import { createVlmAdapter } from '../src/ocr/vlm.ts';

installStreamGuards();

/**
 * `pnpm ocr:vlm` — R9a.T4, the one pass the vision model is loaded for.
 *
 * Every document the rest of run 2 will ever need from this engine, in a single
 * sweep: the clean tier, the degraded tier, the adversarial files, and every
 * XFUND-DE page. A document missed here means loading a multi-gigabyte model
 * again to recover it, so the sweep is deliberately wider than any one story
 * needs.
 *
 * Output goes to `cache/ocr-vlm/`, which R9b reads in phase B with the vision
 * model unloaded. A re-run is all cache hits and makes no inference call.
 */

const config = resolveConfig();

const ensured = await ensureModel(config.ocrVlmModel, {
  preferredBaseUrl: config.ocrVlmBaseUrl === '' ? undefined : config.ocrVlmBaseUrl,
  otherBaseUrls: config.llmBaseUrl === '' ? [] : [config.llmBaseUrl],
  apiKey: config.ocrVlmApiKey === '' ? undefined : config.ocrVlmApiKey,
});
errLine(`ensureModel: ${ensured.outcome} — ${ensured.detail}`);

if (ensured.outcome === 'unavailable') {
  // Named reason, non-zero exit, and the run continues without R9a/R9b. The
  // core value of run 2 does not depend on this story.
  errLine('the vision model could not be loaded; R9a and R9b are skipped');
  process.exit(2);
}

const adapter = await createVlmAdapter(config);

interface Target {
  docId: string;
  path: string;
  kind: 'corpus' | 'benchmark';
}

const targets: Target[] = [];

for (const row of readManifest().documents) {
  targets.push({ docId: row.doc_id, path: documentPath(config, row.doc_id), kind: 'corpus' });
}

extractBenchmarkImages(config);
for (const page of availableXfundPages(config)) {
  targets.push({
    // Namespaced so a benchmark page can never collide with a corpus doc_id.
    docId: `xfund-de-${page.id}`,
    path: benchmarkImagePath(page.image, config),
    kind: 'benchmark',
  });
}

outLine(`${targets.length} target(s): ${targets.filter((t) => t.kind === 'corpus').length} corpus, ${targets.filter((t) => t.kind === 'benchmark').length} benchmark`);

let hits = 0;
let misses = 0;
let failures = 0;
const startedAt = Date.now();

for (const [index, target] of targets.entries()) {
  if (!existsSync(target.path)) {
    errLine(`skip ${target.docId}: no file at ${target.path}`);
    continue;
  }
  try {
    const { result, cacheHit } = await analyzeDocument(target.docId, {
      config,
      adapter,
      path: target.path,
    });
    if (cacheHit) hits += 1;
    else misses += 1;
    if (result.failure !== null) {
      failures += 1;
      errLine(`${target.docId} failed: ${result.failure.reason} — ${result.failure.message}`);
      continue;
    }
    const chars = result.pages.map((page) => page.text).join('').length;
    outLine(
      `[${index + 1}/${targets.length}] ${target.docId} ${cacheHit ? 'cached' : 'read'} ` +
        `chars=${chars} confidence=unavailable`,
    );
  } catch (error) {
    // A `WrongModelLoaded` here is the guard working and must stop the sweep:
    // every remaining document would be read by the wrong engine.
    errLine(`${target.docId}: ${(error as Error).name}: ${(error as Error).message}`);
    throw error;
  }
}

const seconds = (Date.now() - startedAt) / 1000;
outLine(
  `${hits} cached, ${misses} read, ${failures} failed in ${seconds.toFixed(0)}s ` +
    `(${misses === 0 ? 'n/a' : (seconds / misses).toFixed(1)}s per read)`,
);
