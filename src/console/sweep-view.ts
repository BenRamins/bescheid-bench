import { provenanceBanner } from '../eval/report.ts';
import { sweep, type SweepRow } from '../eval/sweep.ts';
import { readAllResults } from '../extract/results.ts';
import { readLabels } from '../golden/labels.ts';
import type { ResolvedConfig } from '../meta/config.ts';

/**
 * `src/console/sweep-view.ts` — OC-07, the threshold sweep view.
 *
 * `GET /api/eval/sweep?split=dev` recomputes the five-row trade-off table by
 * calling `sweep()` (`src/eval/sweep.ts`) directly over the live
 * `readAllResults()` / `readLabels()` per-document signals — the exact
 * function `pnpm eval --sweep` calls via `printSweep` — rather than a second
 * implementation of the coverage/precision/wrong-deadlines math. Unlike
 * `metrics-view.ts`, there is no persisted "run record" to read here: a sweep
 * walks every configured threshold, and only the live per-document results
 * carry enough information to re-gate at a threshold other than the one the
 * pipeline last ran with.
 */

export interface SweepViewBody {
  readonly banner: string;
  readonly split: string;
  readonly rows: readonly SweepRow[];
}

export type SweepViewResult =
  | { readonly ok: true; readonly body: SweepViewBody }
  | { readonly ok: false; readonly status: 400; readonly message: string };

const REACHABLE_SPLIT = 'dev';

/**
 * `—`, never `0.000`. `SweepRow.precision` is `null` exactly when the gate
 * admitted nothing at that threshold — there were no predictions to be right
 * or wrong about, so precision is undefined rather than zero. Exported so
 * both this module's test and the client's render path start from the same
 * rule; there is no bundler here to let the client `import` it directly.
 */
export function formatSweepPrecision(precision: number | null): string {
  return precision === null ? '—' : precision.toFixed(3);
}

/**
 * `--split=test` is refused for the same reason `buildEvalLatest` and
 * `buildEvalArgs` refuse it: the seal (issue 05) is the only door onto the
 * test split, and this view has no seal-reading flow of its own.
 */
export function buildSweepView(config: ResolvedConfig, rawSplit: string | null): SweepViewResult {
  const split = rawSplit ?? REACHABLE_SPLIT;
  if (split !== REACHABLE_SPLIT) {
    return {
      ok: false,
      status: 400,
      message:
        `--split=${JSON.stringify(split)} is not reachable here — only dev is; ` +
        'the test split is issue 05.',
    };
  }

  const labels = readLabels();
  const rows = sweep({ labels, results: readAllResults(config), split });

  return { ok: true, body: { banner: provenanceBanner(labels), split, rows } };
}
