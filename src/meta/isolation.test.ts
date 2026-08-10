import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FIXTURE_ROOT } from '../../vitest.fixture-env.ts';
import { readManifest } from '../corpus/manifest.ts';
import { readAllResults } from '../extract/results.ts';
import { dataPaths, repoPaths, resolveConfig } from './config.ts';
import { repoRoot } from './env.ts';

/**
 * R4 — the evaluated ground truth is never a test input.
 *
 * `pnpm test` used to read `manifest.json`, `golden/` and `$DATA_DIR` straight
 * out of the working tree, and `vitest.global-setup.ts` regenerated all three
 * whenever they looked stale. On a repo holding real human labels that is a
 * suite which destroys the ground truth as a side effect of measuring it.
 *
 * The seam is `$GROUND_TRUTH_DIR`, carried into every worker by
 * `vitest.config.ts`. These are the tests that keep it wired: if the redirection
 * ever comes loose, the whole suite is pointed back at the tracked tree and
 * nothing else would notice.
 */

/** The corpus the fixture root carries: 24 clean + 24 degraded + 3 adversarial. */
const FIXTURE_DOCUMENTS = 51;

function isUnder(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

describe('the suite reads a fixture ground truth, never the evaluated one', () => {
  it('resolves every writable ground-truth path under the fixture root', () => {
    const written = {
      manifest: repoPaths.manifest,
      goldenDir: repoPaths.goldenDir,
      labels: repoPaths.labels,
      splits: repoPaths.splits,
      seal: repoPaths.seal,
      dataDir: resolveConfig().dataDir,
    };
    for (const [name, path] of Object.entries(written)) {
      expect(`${name}: ${isUnder(FIXTURE_ROOT, path)}`).toBe(`${name}: true`);
    }
  });

  it('never resolves to the tracked ground truth', () => {
    expect(repoPaths.manifest).not.toBe(resolve(repoRoot, 'manifest.json'));
    expect(repoPaths.labels).not.toBe(resolve(repoRoot, 'golden', 'labels.jsonl'));
    expect(repoPaths.splits).not.toBe(resolve(repoRoot, 'golden', 'splits.json'));
    expect(repoPaths.seal).not.toBe(resolve(repoRoot, 'golden', 'SEAL.md'));
    expect(resolveConfig().dataDir).not.toBe(resolve(repoRoot, 'data'));
  });

  it('keeps the hand-tracked inputs pinned to the repo root', () => {
    // Conventions, prompts and config are read and never written by any tool, so
    // redirecting them would only hide a missing file — and `smoke.test.ts`
    // fences the real ones.
    expect(repoPaths.conventions).toBe(resolve(repoRoot, 'golden', 'CONVENTIONS.md'));
    expect(repoPaths.prompts).toBe(resolve(repoRoot, 'prompts'));
    expect(repoPaths.config).toBe(resolve(repoRoot, 'config'));
  });

  it('has a fixture corpus and fixture results to read', () => {
    const config = resolveConfig();
    const manifest = readManifest();
    expect(manifest.documents.length).toBe(FIXTURE_DOCUMENTS);
    for (const row of manifest.documents) {
      expect(existsSync(join(dataPaths(config).corpus, `${row.doc_id}.pdf`))).toBe(true);
    }
    // Populated by the global setup: the suites that read results must not owe
    // their green to whatever `pnpm demo` happened to leave in the live tree.
    expect(readAllResults(config).length).toBe(FIXTURE_DOCUMENTS);
  });

  it('follows $GROUND_TRUTH_DIR at call time, not at import time', () => {
    // The mechanism regression test. Import-time constants were the original
    // defect: a worker could not redirect them however it set its environment.
    const fixtureLabels = repoPaths.labels;
    const elsewhere = join(tmpdir(), 'ground-truth-round-trip');

    vi.stubEnv('GROUND_TRUTH_DIR', elsewhere);
    expect(repoPaths.labels).toBe(resolve(elsewhere, 'golden', 'labels.jsonl'));
    expect(repoPaths.manifest).toBe(resolve(elsewhere, 'manifest.json'));

    vi.unstubAllEnvs();
    expect(repoPaths.labels).toBe(fixtureLabels);
  });
});
