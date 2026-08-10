import type { EvalRun } from '../eval/record.ts';
import { provenanceBanner } from '../eval/report.ts';
import { readSeal, recordSealRead, SEAL_FLAG, type Seal } from '../golden/seal.ts';
import { readLabels } from '../golden/labels.ts';
import { repoPaths, type ResolvedConfig } from '../meta/config.ts';
import { findLatestEvalRun } from './metrics-view.ts';

/**
 * `src/console/seal-view.ts` — OC-05, the seal guard.
 *
 * The test split has no other door onto the console: `runner.ts`'s
 * `buildEvalArgs` refuses `--split=test` before a process is ever spawned,
 * and `metrics-view.ts`'s `buildEvalLatest` refuses any split but `dev`. This
 * file is the one exception, and it is deliberately narrow — `buildSealStatus`
 * is a read-only echo of `readSeal()` (PRD § the console never computes a
 * number), and `applySealRead` is the only console code that calls
 * `recordSealRead()`, which is in turn the only code anywhere that writes
 * `golden/SEAL.md`'s counter. A request whose `confirm` field is not the
 * flag string, byte for byte, never reaches that call.
 */

// ---- GET /api/seal — read-only, before anything is offered -----------------

/** `readSeal()`, unmodified — the count and full log a human sees before typing anything. */
export function buildSealStatus(path: string = repoPaths.seal): Seal {
  return readSeal(path);
}

// ---- POST /api/seal/read — the one path that can increment test_reads ------

export interface SealReadBody {
  readonly seal: Seal;
  readonly banner: string;
  /** The latest recorded `eval --split=test` run, or `null` if none has ever been written. */
  readonly run: EvalRun | null;
  /** Basename only, same discipline as `metrics-view.ts` — `$DATA_DIR` is never sent to the client. */
  readonly file: string | null;
}

export type SealReadResult =
  | { readonly ok: true; readonly body: SealReadBody }
  | { readonly ok: false; readonly status: 400; readonly message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validate, record, and reveal — in that order. `confirm` must equal
 * `SEAL_FLAG` exactly: not trimmed, not case-folded, not "close enough".
 * Acceptance criterion 2 is this early return — a near-miss refuses before
 * `recordSealRead` is even called, so nothing is written.
 *
 * The test-split run lookup reuses `findLatestEvalRun` — the same function
 * `metrics-view.ts` uses for `dev` — rather than a second copy of "find the
 * newest `eval-<split>-*.json`". It runs even when no run record exists yet:
 * the read is recorded regardless, and the body reports `run: null` so the
 * console can render its own "run the CLI first" hint.
 */
export function applySealRead(
  rawBody: unknown,
  config: ResolvedConfig,
  path: string = repoPaths.seal,
): SealReadResult {
  const body = isRecord(rawBody) ? rawBody : {};
  if (body.confirm !== SEAL_FLAG) {
    return {
      ok: false,
      status: 400,
      message:
        `refusing to read the test split — type the exact flag ${JSON.stringify(SEAL_FLAG)} ` +
        'into the field. Nothing was recorded.',
    };
  }

  const seal = recordSealRead(new Date().toISOString(), path, 'console');
  const found = findLatestEvalRun(config, 'test');

  return {
    ok: true,
    body: {
      seal,
      banner: provenanceBanner(readLabels()),
      run: found?.run ?? null,
      file: found?.file ?? null,
    },
  };
}
