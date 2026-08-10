import { defineConfig } from 'vitest/config';
import { FIXTURE_ENV } from './vitest.fixture-env.ts';

/**
 * AMT-61 / BL-A1 — under `vitest run`, stdout is piped, so Windows auto-detect
 * would otherwise fire *inside the test process* and flip every existing
 * output assertion (`toContain('§ 355')`, `toContain('← lowest')`, the
 * console cross-check) to their ASCII form. Pinning `utf8` here means the
 * suite asserts the canonical rendering everywhere; the ASCII path is covered
 * by direct calls to `toAscii`/`resolveOutputEncoding` instead.
 */
const TEST_ENV = { ...FIXTURE_ENV, OUTPUT_ENCODING: 'utf8' } as const;

/**
 * Files that depend on the global-setup fixture tree (`test-fixtures/`) — P15.
 *
 * The review's own file list here was wrong (4 files); the real count is 28,
 * verified individually rather than by pattern alone:
 *
 * - Every `src/console/**` file, regardless of whether it happens to read
 *   results today — real HTTP servers, real port binding, real child-process
 *   spawning (`runner.test.ts` among others), and `vi.stubEnv`.
 * - Files with a module- or describe-scope `readAllResults()` / `readManifest()`
 *   / `readLabels()` against the *default* (non-scratch) path: `extract.test.ts`,
 *   `batch.test.ts`, `deadline-accuracy.test.ts`, `sensitivity.test.ts`,
 *   `explain.test.ts`, `sweep.test.ts` (eval), `queue.test.ts` (gate, its
 *   "against the real corpus" block).
 * - Files that read real corpus PDFs or run real OCR/recognition:
 *   `local.test.ts`, `degrade.test.ts`, `probe.test.ts`, `classify.test.ts`
 *   (`analyzeDocument('syn-1-000')`), `fetch.test.ts` (`beforeAll` reads
 *   `syn-1-000.pdf` off disk).
 * - `generate.test.ts` and `fixture.test.ts` — both call
 *   `vi.stubEnv('GROUND_TRUTH_DIR', ...)`. `fixture.test.ts` is not in the
 *   hardening-pass review's two-file count for this pattern but does the same
 *   thing at two call sites; included for the same reason.
 * - `isolation.test.ts` — the tripwire for this whole redirection, asserts
 *   exactly 51 fixture documents.
 * - `smoke.test.ts` — spawns the real CLI end to end.
 * - `doctor.test.ts` — reads and rewrites the actual repo-root `.env`
 *   (`envPath`, not redirectable), which two other files also touch
 *   (`config-api.test.ts`, `backend-status.test.ts`, both already here via the
 *   console rule). Kept serial so nothing in the parallel project can read a
 *   `.env` mid-rewrite.
 */
const SERIAL_TESTS = [
  'src/console/**/*.test.ts',
  'src/extract/extract.test.ts',
  'src/extract/batch.test.ts',
  'src/ocr/local.test.ts',
  // R9a. Same rule as `local.test.ts` — it exercises a real OCR adapter and,
  // through `src/ocr/page-image.ts`, loads the `@napi-rs/canvas` native module.
  // In the parallel project that reliably killed a forked worker: the run
  // reported 64 of 65 files "passed" while this file's 18 tests never executed,
  // which is the worst possible failure shape — green, and eighteen assertions
  // short.
  'src/ocr/vlm.test.ts',
  'src/ocr/page-image.test.ts',
  'src/rules/deadline-accuracy.test.ts',
  'src/eval/sensitivity.test.ts',
  'src/eval/explain.test.ts',
  'src/eval/sweep.test.ts',
  // R4.T4 — reads the fixture corpus's results and labels.
  'src/eval/headline.test.ts',
  'src/gate/queue.test.ts',
  'src/meta/isolation.test.ts',
  'src/meta/smoke.test.ts',
  'src/meta/doctor.test.ts',
  // R8 — spawns the real reset CLI against a scratch `$DATA_DIR` inside the repo.
  'src/meta/reset-preserves.test.ts',
  // R6.T3 — reads the committed run records and the real README.
  'src/meta/readme-numbers.test.ts',
  'src/synth/generate.test.ts',
  'src/synth/degrade.test.ts',
  'src/synth/probe.test.ts',
  'src/classify/accuracy.test.ts',
  'src/classify/classify.test.ts',
  'src/corpus/fetch.test.ts',
  'src/llm/fixture.test.ts',
];

export default defineConfig({
  test: {
    // Project-level `reporters` is not legal in vitest 4.1.10 — stays on the
    // root `test` block, shared by both projects below.
    reporters: ['default'],
    projects: [
      {
        test: {
          name: 'serial',
          include: SERIAL_TESTS,
          // R4: every worker reads the fixture corpus and the fixture ground
          // truth, never the tree under evaluation.
          env: { ...TEST_ENV },
          // Generates the fixture corpus and its results when missing, so the
          // suite is green from a clean clone.
          globalSetup: ['./vitest.global-setup.ts'],
          // Corpus generation and OCR are I/O heavy; a cold cache means
          // tesseract reads 24 rasterised pages.
          testTimeout: 300_000,
          hookTimeout: 300_000,
          // These files share one `$DATA_DIR` tree (and, for a few, the real
          // repo-root `.env`) and several mutate it.
          fileParallelism: false,
        },
      },
      {
        test: {
          name: 'parallel',
          include: ['src/**/*.test.ts'],
          exclude: SERIAL_TESTS,
          // Harmless even though these files do not need it: redirects any
          // incidental `resolveConfig()` call away from the tree under
          // evaluation rather than leaving it to default to the repo root.
          env: { ...TEST_ENV },
        },
      },
    ],
  },
});
