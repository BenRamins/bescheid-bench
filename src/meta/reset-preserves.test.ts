import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { dataPaths, resolveConfig } from './config.ts';
import { repoRoot } from './env.ts';

/**
 * A3.3 — the derived record's name, from the module that owns the layout.
 *
 * Only the basename is used, which is the same string whatever `$DATA_DIR`
 * resolves to here; the scratch tree below is where the file is actually
 * written.
 */
const OCR_BENCHMARK_FILE = basename(dataPaths(resolveConfig()).ocrBenchmark);

/**
 * R8 — `pnpm reset` may not destroy what it cannot cheaply rebuild.
 *
 * `reset`'s premise was "the corpus and the results are regenerable", and it
 * deleted `$DATA_DIR` entire. That was true while everything under it came from
 * `pnpm generate:corpus`. Run 2 put two things there that are not:
 *
 * - `benchmarks/` — 264 MB of third-party archive, re-fetched only over a
 *   network this repo otherwise never requires
 * - `cache/ocr-vlm/` — 250 documents of vision-model output, rebuilt only by
 *   loading a multi-gigabyte model again
 *
 * V2 added a third, `runs/`: experiment records that need a live LLM backend to
 * rebuild, and that `run-numbers.json` reads to pin a figure the README states.
 *
 * It was found the expensive way: `pnpm smoke` starts from a clean state, and
 * the run's own closing verification deleted both.
 *
 * The scratch tree below is under the system temp directory and is created and
 * removed by this test, so nothing here can touch the real `$DATA_DIR`.
 */

const scratches: string[] = [];
afterEach(() => {
  for (const dir of scratches.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/**
 * Doc ids the seeded `manifest.oparl.json` below declares — run 3.
 *
 * `reset` preserves fetched documents **by doc id from the manifest**, not by a
 * filename prefix, so the fixture has to carry a manifest for the preservation
 * to fire at all. That is the property worth testing: an id that looks nothing
 * like its corpus name is still preserved, and a synthetic document is still
 * cleared.
 */
const FETCHED_IDS = ['oparl-aarbergen-93', 'zz-odd-shaped-id-7'];

/** A `$DATA_DIR` inside the repo — `reset` refuses anything outside it, by design. */
function seedDataDir(): { absolute: string; relative: string } {
  const absolute = mkdtempSync(join(repoRoot, 'data', 'reset-test-'));
  scratches.push(absolute);
  for (const dir of [
    'benchmarks/xfund-de',
    'cache/ocr-vlm',
    'cache/ocr',
    'results',
    'corpus',
    'runs/abc123',
  ]) {
    mkdirSync(join(absolute, ...dir.split('/')), { recursive: true });
  }
  for (const file of [
    'benchmarks/xfund-de/de.val.zip',
    'cache/ocr-vlm/doc.json',
    'cache/ocr/doc.json',
    'results/doc.json',
    // A regenerable run record in the same directory as the derived one below —
    // it must still be cleared, or "preserve the benchmark record" would have
    // quietly become "stop clearing results/".
    'results/eval-dev-7c0ac2004b.json',
    'corpus/doc.pdf',
    'runs/abc123/run.json',
  ]) {
    writeFileSync(join(absolute, ...file.split('/')), 'x');
  }
  // A3.3 — the derived OCR benchmark record. Its name is taken from the layout
  // module rather than typed here, so a rename cannot leave this test asserting
  // preservation of a file nothing writes any more.
  writeFileSync(join(absolute, 'results', OCR_BENCHMARK_FILE), 'x');
  // The fetched corpus: its documents and its results, beside the synthetic
  // ones in the same two directories.
  for (const id of FETCHED_IDS) {
    writeFileSync(join(absolute, 'corpus', `${id}.pdf`), 'x');
    writeFileSync(join(absolute, 'results', `${id}.json`), 'x');
  }
  // The manifest `reset` reads the ids out of. Written into this scratch tree
  // and pointed at with `$GROUND_TRUTH_DIR`, so the test never consults — or
  // depends on the contents of — the repo's real `manifest.oparl.json`.
  writeFileSync(
    join(absolute, 'manifest.oparl.json'),
    JSON.stringify({ documents: FETCHED_IDS.map((doc_id) => ({ doc_id })) }),
  );
  return { absolute, relative: `./data/${absolute.slice(join(repoRoot, 'data').length + 1)}` };
}

function runReset(dataDir: string, extra: string[] = []): void {
  execFileSync('npx', ['tsx', 'scripts/reset.ts', '--yes', ...extra], {
    cwd: repoRoot,
    // `$GROUND_TRUTH_DIR` follows `$DATA_DIR` here so the fetched-corpus
    // manifest seeded above is the one `reset` reads.
    env: { ...process.env, DATA_DIR: dataDir, GROUND_TRUTH_DIR: dataDir },
    encoding: 'utf8',
    shell: process.platform === 'win32',
  });
}

describe('pnpm reset --yes', () => {
  it('keeps the benchmark archive and the vision cache, and clears everything else', () => {
    const { absolute, relative } = seedDataDir();
    runReset(relative);

    // Kept: the three that cost a download, a model load, or a live backend.
    expect(existsSync(join(absolute, 'benchmarks', 'xfund-de', 'de.val.zip'))).toBe(true);
    expect(existsSync(join(absolute, 'cache', 'ocr-vlm', 'doc.json'))).toBe(true);
    // V2 — an experiment record is rebuilt only against a live LLM, and
    // `run-numbers.json` reads the newest one to pin a README figure.
    expect(existsSync(join(absolute, 'runs', 'abc123', 'run.json'))).toBe(true);

    // Cleared: everything `pnpm demo` rebuilds in minutes.
    expect(existsSync(join(absolute, 'results', 'doc.json'))).toBe(false);
    expect(existsSync(join(absolute, 'corpus', 'doc.pdf'))).toBe(false);
    expect(existsSync(join(absolute, 'cache', 'ocr', 'doc.json'))).toBe(false);
  });

  it('keeps documents fetched from third-party endpoints, and their results', () => {
    // Run 3. `pnpm smoke` reset these away, `pnpm demo` rebuilds only the
    // synthetic corpus, and `pnpm eval --all` then reported 0.000 for a corpus
    // that was merely absent. Re-fetching needs four municipal endpoints to
    // answer, and R3 recorded that three others did not.
    const { absolute, relative } = seedDataDir();
    runReset(relative);

    for (const id of FETCHED_IDS) {
      expect(existsSync(join(absolute, 'corpus', `${id}.pdf`)), `${id}.pdf was deleted`).toBe(true);
      expect(existsSync(join(absolute, 'results', `${id}.json`)), `${id}.json was deleted`).toBe(
        true,
      );
    }
    // And the synthetic half of the same two directories is still cleared —
    // preserving the whole directory would have defeated reset entirely.
    expect(existsSync(join(absolute, 'corpus', 'doc.pdf'))).toBe(false);
    expect(existsSync(join(absolute, 'results', 'doc.json'))).toBe(false);
  });

  it('keeps the derived OCR benchmark record, and still clears the eval run records beside it', () => {
    // A3.3. `pnpm smoke` opens with `pnpm reset --yes`, and `run-numbers.json`
    // pins README § 1 — the XFUND A/B table, the strongest evidence in this
    // repo — to this one file. The required gate was destroying it, and A2.6a's
    // first `pnpm readme:numbers` produced `"ocr": {}` as a result. The second
    // assertion is the one that stops the fix over-reaching: `eval-*.json` in
    // the same directory is regenerable and must still go.
    const { absolute, relative } = seedDataDir();
    runReset(relative);

    expect(
      existsSync(join(absolute, 'results', OCR_BENCHMARK_FILE)),
      `${OCR_BENCHMARK_FILE} was deleted — the README's OCR block cannot be regenerated`,
    ).toBe(true);
    expect(existsSync(join(absolute, 'results', 'eval-dev-7c0ac2004b.json'))).toBe(false);
    expect(existsSync(join(absolute, 'results', 'doc.json'))).toBe(false);
  });

  it('preserves the benchmark record with no fetched corpus present at all', () => {
    // The preservation may not ride on the fetched-corpus walk: `results/` was
    // only cleared file by file when a third-party manifest existed, so on a
    // tree with none — a fresh clone that has run `eval:ocr` and nothing else —
    // the whole directory went in one `rmSync`.
    const { absolute, relative } = seedDataDir();
    rmSync(join(absolute, 'manifest.oparl.json'));
    runReset(relative);

    expect(existsSync(join(absolute, 'results', OCR_BENCHMARK_FILE))).toBe(true);
    expect(existsSync(join(absolute, 'results', 'doc.json'))).toBe(false);
  });

  it('deletes the fetched corpus too under --all', () => {
    const { absolute, relative } = seedDataDir();
    runReset(relative, ['--all']);
    for (const id of FETCHED_IDS) {
      expect(existsSync(join(absolute, 'corpus', `${id}.pdf`))).toBe(false);
    }
  });

  it('deletes them too under --all, which is the only way to lose them', () => {
    const { absolute, relative } = seedDataDir();
    runReset(relative, ['--all']);

    expect(existsSync(join(absolute, 'benchmarks'))).toBe(false);
    expect(existsSync(join(absolute, 'cache'))).toBe(false);
    expect(existsSync(join(absolute, 'runs'))).toBe(false);
    expect(existsSync(join(absolute, 'results', OCR_BENCHMARK_FILE))).toBe(false);
  });

  it('still refuses without --yes, deleting nothing', () => {
    const { absolute, relative } = seedDataDir();
    expect(() =>
      execFileSync('npx', ['tsx', 'scripts/reset.ts'], {
        cwd: repoRoot,
        env: { ...process.env, DATA_DIR: relative },
        encoding: 'utf8',
        shell: process.platform === 'win32',
      }),
    ).toThrow();
    expect(existsSync(join(absolute, 'results', 'doc.json'))).toBe(true);
  });
});
