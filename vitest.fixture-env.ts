import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where `pnpm test` keeps its own corpus and its own ground truth.
 *
 * R4: the corpus under evaluation must never be a test input. `manifest.json`,
 * `golden/` and `$DATA_DIR` in the working tree are the *evaluated* artefacts —
 * and `vitest.global-setup.ts` regenerates them whenever they look stale. Once
 * `golden/labels.jsonl` carries human labels, that is a suite which destroys the
 * ground truth as a side effect of measuring it.
 *
 * So the suite gets its own disposable tree. `vitest.config.ts` puts these two
 * keys in `test.env`, which reaches every worker; `vitest.global-setup.ts`
 * assigns them into its own `process.env`, which `test.env` does not reach.
 *
 * `test-fixtures/` is gitignored and safe to delete: the deterministic generator
 * rebuilds it at the same seed, byte for byte.
 */

export const FIXTURE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), 'test-fixtures');

/**
 * The two preflight keys that redirect the suite away from the evaluated tree.
 * Uppercase names, because environment-variable lookup is case-insensitive on
 * Windows and case-sensitive everywhere else.
 */
export const FIXTURE_ENV = {
  DATA_DIR: resolve(FIXTURE_ROOT, 'data'),
  GROUND_TRUTH_DIR: FIXTURE_ROOT,
} as const;

/**
 * Take the operator's preflight variables out of a test's way, and give them
 * back afterwards.
 *
 * `src/meta/doctor.test.ts` and `src/console/backend-status.test.ts` both work
 * by writing a scratch `.env` and asserting what resolves from it. Production
 * precedence is process environment **over** `.env` — correct, and exactly what
 * lets `LLM_ADAPTER=fixture pnpm test` mean anything — so under the offline
 * guard the ambient value silently beat the file those tests had just written,
 * and eight of them failed on a machine where they pass online. That is a hole
 * in the tests' isolation, not a disagreement about precedence: the assertion
 * is about what `.env` says, and it must read the same on every machine and
 * under every guard.
 *
 * `DATA_DIR` and `GROUND_TRUTH_DIR` are deliberately kept — those two are the
 * redirect that stops the suite writing over the evaluated ground truth, and
 * clearing them would point a test at the real tree.
 */
export function clearAmbientPreflight(keep: readonly string[] = Object.keys(FIXTURE_ENV)): () => void {
  const kept = new Set(keep);
  const saved = new Map<string, string>();
  for (const [key, value] of Object.entries(process.env)) {
    if (kept.has(key) || !PREFLIGHT_ENV_KEYS.has(key) || value === undefined) continue;
    saved.set(key, value);
    delete process.env[key];
  }
  return () => {
    for (const [key, value] of saved) process.env[key] = value;
  };
}

/**
 * Named here rather than imported from `src/meta/env.ts`, so this module stays
 * loadable by `vitest.config.ts` without pulling repo code into the config.
 * `src/meta/env.test.ts` asserts the two lists agree.
 */
export const PREFLIGHT_ENV_KEYS: ReadonlySet<string> = new Set([
  'OCR_ADAPTER',
  'LLM_ADAPTER',
  'EXTRACTION_MODEL',
  'LLM_BASE_URL',
  'LLM_API_KEY',
  'OCR_VLM_TRANSPORT',
  'OCR_VLM_BASE_URL',
  'OCR_VLM_MODEL',
  'OCR_VLM_API_KEY',
  'DATA_DIR',
  'GATE_THRESHOLD',
  'GROUND_TRUTH_DIR',
  'PIPELINE_CONCURRENCY',
]);
