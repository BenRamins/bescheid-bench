import { existsSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { FIXTURE_ENV, FIXTURE_ROOT } from './vitest.fixture-env.ts';
import { readManifest } from './src/corpus/manifest.ts';
import { processDocument } from './src/extract/pipeline.ts';
import { readAllResults } from './src/extract/results.ts';
import { FixtureAdapter } from './src/llm/fixture.ts';
import { dataPaths, repoPaths, resolveConfig, type ResolvedConfig } from './src/meta/config.ts';
import { shutdownOcr } from './src/ocr/local.ts';
import { generateCorpus } from './src/synth/generate.ts';

/**
 * The suite reads a corpus and a set of results, so the suite makes its own.
 *
 * `pnpm test` has to be green from a clean clone (the build plan's definition of done)
 * and a clean clone has neither. It used to build them in the working tree,
 * which made the evaluated ground truth a test input — R4. Everything here now
 * lands in `test-fixtures/`, and the tripwire below refuses to run if it does
 * not: a suite that regenerates `golden/labels.jsonl` to make itself green
 * destroys the only artefact in this repo that cannot be regenerated.
 *
 * Cold this costs about a minute — 51 documents rasterised, OCR'd and put
 * through the pipeline. Warm it costs nothing.
 */

export const CORPUS_COUNT = 24;
export const CORPUS_SEED = 1;

/** Fail closed rather than write a single byte outside the fixture root. */
function assertUnderFixtureRoot(config: ResolvedConfig): void {
  const resolved: Record<string, string> = {
    DATA_DIR: config.dataDir,
    GROUND_TRUTH_DIR: config.groundTruthDir,
    manifest: repoPaths.manifest,
    labels: repoPaths.labels,
    splits: repoPaths.splits,
    seal: repoPaths.seal,
  };
  const escaped = Object.entries(resolved).filter(([, path]) => {
    const rel = relative(FIXTURE_ROOT, path);
    return rel !== '' && (rel.startsWith('..') || isAbsolute(rel));
  });

  if (escaped.length > 0) {
    throw new Error(
      `[setup] refusing to run the suite: ${escaped
        .map(([name, path]) => `${name}=${path}`)
        .join(', ')} resolved outside ${FIXTURE_ROOT}. The setup below generates a corpus and ` +
        'would overwrite the ground truth under evaluation. Check `test.env` in ' +
        'vitest.config.ts and FIXTURE_ENV in vitest.fixture-env.ts.',
    );
  }
}

export default async function setup(): Promise<void> {
  // `test.env` reaches the workers but not this process. Assign it first, before
  // anything resolves a path — `repoPaths` reads the variable on every access.
  Object.assign(process.env, FIXTURE_ENV);

  const config = resolveConfig();
  assertUnderFixtureRoot(config);

  const expected = CORPUS_COUNT * 2 + 3;
  const corpusComplete = (): boolean => {
    let manifest;
    try {
      manifest = readManifest();
    } catch {
      // A fixture manifest left by an older checkout — one predating N1's
      // `provenance` field, say — fails the schema and would then be refused as
      // unreadable by the write guard, deadlocking the suite. Deleting it is
      // safe here and only here: `assertUnderFixtureRoot` above has already
      // proven this path is the disposable tree, and the generator rebuilds it
      // byte for byte at the same seed.
      rmSync(repoPaths.manifest, { force: true });
      return false;
    }
    return (
      manifest.documents.length === expected &&
      manifest.documents.every((row) =>
        existsSync(join(dataPaths(config).corpus, `${row.doc_id}.pdf`)),
      )
    );
  };

  if (!corpusComplete()) {
    process.stdout.write(
      `[setup] generating the fixture corpus (${expected} documents, seed ${CORPUS_SEED}) ` +
        `under ${FIXTURE_ROOT}\n`,
    );
    // Deliberately without `overwriteHumanLabels` or `overwriteHumanCorpus`:
    // the fixture root only ever holds synthetic rows, so R1's and N1's guards
    // standing armed here are a second tripwire on the redirection above.
    await generateCorpus({ count: CORPUS_COUNT, seed: CORPUS_SEED, degraded: true, config });

    if (!corpusComplete()) {
      throw new Error(
        `[setup] the fixture corpus under ${FIXTURE_ROOT} is still incomplete after ` +
          'generating it. Delete test-fixtures/ and rerun.',
      );
    }
  }

  // Results too: the suites that read `$DATA_DIR/results` used to pass only
  // because `pnpm demo` had left a live run behind, which made them depend on
  // the order someone happened to run commands in.
  const manifest = readManifest();
  if (readAllResults(config).length < manifest.documents.length) {
    process.stdout.write(
      `[setup] running the pipeline over ${manifest.documents.length} fixture documents ` +
        '(recorded fixtures only, no model)\n',
    );
    // Forced rather than selected: the fixture set must not change shape because
    // someone happens to have Ollama running.
    const adapter = new FixtureAdapter();
    for (const row of manifest.documents) {
      await processDocument(row.doc_id, { config, manifest, adapter });
    }
    await shutdownOcr();
  }
}
