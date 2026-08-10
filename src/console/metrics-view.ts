import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { comparatorFor, EVAL_FIELDS, type EvalField } from '../eval/match.ts';
import { EvalRunSchema, type EvalRun } from '../eval/record.ts';
import { provenanceBanner } from '../eval/report.ts';
import { readLabels } from '../golden/labels.ts';
import { dataPaths, type ResolvedConfig } from '../meta/config.ts';

/**
 * `src/console/metrics-view.ts` — OC-06.
 *
 * `GET /api/eval/latest` reads the newest `eval-<split>-*.json` the CLI
 * already wrote under `$DATA_DIR/results/` (`src/eval/record.ts`) and the
 * provenance banner off the same `readLabels()` / `provenanceBanner()` pair
 * `scripts/eval.ts` calls. Nothing here recomputes precision, recall or the
 * banner text — PRD § The one architectural rule: "the console never
 * computes a number."
 */

export interface MatchRuleEntry {
  readonly field: EvalField;
  readonly rule: string;
}

/**
 * `COMPARATORS[field].rule` for every evaluated field — the exact text
 * `renderMatchRules` prints for the CLI table, never paraphrased here.
 */
export function evalMatchRules(): readonly MatchRuleEntry[] {
  return EVAL_FIELDS.map((field) => ({ field, rule: comparatorFor(field).rule }));
}

export interface FoundEvalRun {
  readonly run: EvalRun;
  /** Basename only — `$DATA_DIR` is a server-side absolute path, never sent to the client. */
  readonly file: string;
}

/**
 * The newest `eval-<split>-*.json` under `$DATA_DIR/results/`, chosen by
 * `ran_at` (lexically comparable — both are `new Date().toISOString()`), or
 * `null` if none has ever been written. A file that fails schema validation
 * is skipped rather than thrown, the same leniency `readAllResults` applies
 * to a corrupt per-document result — one anomalous file must not take the
 * whole view down.
 */
export function findLatestEvalRun(config: ResolvedConfig, split: string): FoundEvalRun | null {
  const dir = dataPaths(config).results;
  if (!existsSync(dir)) return null;

  const prefix = `eval-${split}-`;
  let latest: FoundEvalRun | null = null;

  for (const file of readdirSync(dir)) {
    if (!file.startsWith(prefix) || !file.endsWith('.json')) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    } catch {
      continue;
    }
    const result = EvalRunSchema.safeParse(parsed);
    if (!result.success) continue;

    if (latest === null || result.data.ran_at > latest.run.ran_at) {
      latest = { run: result.data, file };
    }
  }

  return latest;
}

export interface EvalLatestBody {
  readonly banner: string;
  readonly split: string;
  readonly run: EvalRun;
  readonly file: string;
  readonly matchRules: readonly MatchRuleEntry[];
}

export type EvalLatestResult =
  | { readonly ok: true; readonly body: EvalLatestBody }
  | { readonly ok: false; readonly status: 400; readonly message: string }
  | { readonly ok: false; readonly status: 404; readonly message: string; readonly banner: string };

const REACHABLE_SPLIT = 'dev';

/**
 * `--split=test` is refused here for the same reason `buildEvalArgs` refuses
 * it in `src/console/runner.ts`: the seal (issue 05) is the only door onto
 * the test split, and this read-only view has no seal-reading flow of its own.
 *
 * The banner always comes first — computed before the run-record lookup, so
 * a missing run record still returns it (PRD invariant 2 is not conditioned
 * on there being a number to show yet).
 */
export function buildEvalLatest(config: ResolvedConfig, rawSplit: string | null): EvalLatestResult {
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

  const banner = provenanceBanner(readLabels());
  const found = findLatestEvalRun(config, split);
  if (found === null) {
    return {
      ok: false,
      status: 404,
      message: 'no eval run recorded yet — run `pnpm eval --split=dev` first.',
      banner,
    };
  }

  return {
    ok: true,
    body: { banner, split, run: found.run, file: found.file, matchRules: evalMatchRules() },
  };
}
