import { existsSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import {
  PREFLIGHT_KEYS,
  envPath,
  readEnvFile,
  repoRoot,
  resolveDataDir,
  resolvePreflight,
  resolvePreflightDetailed,
  serialiseDotenv,
  type PreflightKey,
  type PreflightSource,
} from '../meta/env.ts';

/**
 * `src/console/config-api.ts` — OC-02.
 *
 * `GET /api/config` surfaces `resolvePreflightDetailed` (`src/meta/env.ts`) —
 * the exact value/source precedence `pnpm doctor` already implements — never
 * a second copy of it (PRD § The one architectural rule). `LLAMACPP_BASE_URL`
 * rides alongside it, read-only: it is deliberately not a preflight key
 * (`src/meta/config.ts` § comment — this file never reopens for a swap), so
 * it is reported straight from `process.env`, never from `.env`.
 *
 * `PUT /api/config` validates, merges the request into whatever `.env`
 * currently holds, and writes through `serialiseDotenv` — the same function
 * `pnpm doctor` calls (`src/meta/doctor.ts`) — so a console write and a
 * doctor write of the same values are byte-identical. Like `runDoctor`, this
 * has no injection seam for the write target: it always reads and writes the
 * real `.env`, which is why `config-api.test.ts` follows `doctor.test.ts`'s
 * convention of snapshotting and restoring it around each test.
 */

// ---- GET /api/config ---------------------------------------------------------

export interface ConfigFieldView {
  readonly key: PreflightKey;
  readonly value: string;
  readonly source: PreflightSource;
}

export interface LlamacppFieldView {
  readonly value: string;
  readonly set: boolean;
  readonly readOnly: true;
  readonly note: string;
}

export interface ConfigViewBody {
  readonly fields: readonly ConfigFieldView[];
  readonly llamacppBaseUrl: LlamacppFieldView;
}

const LLAMACPP_NOTE =
  'process environment variable, not a preflight key — set it in the shell that starts ' +
  '`pnpm console`, never in .env. See src/meta/config.ts.';

export function buildConfigView(
  fileValues: Record<string, string> = readEnvFile(),
  processEnv: NodeJS.ProcessEnv = process.env,
): ConfigViewBody {
  const detailed = resolvePreflightDetailed(fileValues, processEnv);
  const fields = PREFLIGHT_KEYS.map((key) => ({ key, ...detailed[key] }));

  const raw = processEnv.LLAMACPP_BASE_URL;
  const set = raw !== undefined && raw !== '';
  return {
    fields,
    llamacppBaseUrl: { value: set ? raw : '', set, readOnly: true, note: LLAMACPP_NOTE },
  };
}

// ---- PUT /api/config ----------------------------------------------------------

export type ConfigUpdateResult =
  | { readonly ok: true; readonly body: ConfigViewBody }
  | { readonly ok: false; readonly status: 400; readonly message: string };

const PREFLIGHT_KEY_SET: ReadonlySet<string> = new Set(PREFLIGHT_KEYS);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refused(message: string): ConfigUpdateResult {
  return { ok: false, status: 400, message };
}

/** `GATE_THRESHOLD` must parse as a finite number in `[0, 1]` — the issue's own rule. */
function validateGateThreshold(raw: string): string | null {
  const n = Number(raw);
  if (raw.trim() === '' || !Number.isFinite(n) || n < 0 || n > 1) {
    return `GATE_THRESHOLD must be a number in [0, 1], got ${JSON.stringify(raw)}`;
  }
  return null;
}

/**
 * `PIPELINE_CONCURRENCY` must be a whole number in `[1, 64]` — AMT-65. Mirrors
 * `asConcurrency`'s bounds in `src/meta/config.ts`, but refuses rather than
 * silently falling back: a console write is a deliberate action, not an
 * unattended run reading a possibly-stale `.env`. The ceiling is duplicated
 * rather than imported, the same way this file's other validators stand apart
 * from `src/meta/config.ts`'s coercers — update both if it ever moves.
 */
function validateConcurrency(raw: string): string | null {
  const trimmed = raw.trim();
  const n = Number(trimmed);
  const isWholeNumber = trimmed !== '' && Number.isInteger(n);
  if (!isWholeNumber || n < 1 || n > 64) {
    return `PIPELINE_CONCURRENCY must be a whole number in [1, 64], got ${JSON.stringify(raw)}`;
  }
  return null;
}

/**
 * `DATA_DIR`'s containment, reused verbatim from `scripts/reset.ts` —
 * including the `golden`/`prompts`/`.git` checkout guard — because `pnpm
 * reset` deletes `$DATA_DIR` outright and those three are the one artefact
 * in this repo that cannot be regenerated.
 */
function validateDataDir(raw: string): string | null {
  const resolved = resolveDataDir(raw);
  const withinRepo = relative(repoRoot, resolved);
  if (withinRepo === '' || withinRepo.startsWith('..') || isAbsolute(withinRepo)) {
    return (
      `DATA_DIR must resolve to a directory strictly inside ${repoRoot} — the next ` +
      `\`pnpm reset\` deletes it outright. Got ${JSON.stringify(raw)} → ${resolved}.`
    );
  }
  for (const precious of ['golden', 'prompts', '.git'] as const) {
    if (existsSync(join(resolved, precious))) {
      return (
        `DATA_DIR=${JSON.stringify(raw)} resolves to a directory containing ${precious}/ — ` +
        'that is a checkout, not a data directory.'
      );
    }
  }
  return null;
}

/**
 * `GROUND_TRUTH_DIR`'s containment is the same shape — must not escape
 * `repoRoot` — but not the same rule as `DATA_DIR`: its own documented
 * default (`.`, R4) *is* the repo root, and its whole purpose is naming a
 * directory that holds `golden/`, so neither "equals repoRoot" nor the
 * checkout guard applies here the way it does to `DATA_DIR`. Nothing deletes
 * this directory — the risk is silently reading/writing the wrong ground
 * truth from outside the repo, which is exactly what escaping `repoRoot`
 * would do.
 */
function validateGroundTruthDir(raw: string): string | null {
  const resolved = resolveDataDir(raw);
  const withinRepo = relative(repoRoot, resolved);
  if (withinRepo.startsWith('..') || isAbsolute(withinRepo)) {
    return `GROUND_TRUTH_DIR must resolve to a directory inside ${repoRoot}. Got ${JSON.stringify(raw)} → ${resolved}.`;
  }
  return null;
}

function unknownFieldMessage(key: string): string {
  if (key === 'LLAMACPP_BASE_URL') {
    return 'LLAMACPP_BASE_URL is read-only — a process environment variable, not a preflight key.';
  }
  return `unknown config field ${JSON.stringify(key)} — expected one of ${PREFLIGHT_KEYS.join(', ')}`;
}

/**
 * Validate, merge into whatever `.env` currently holds, and write through
 * `serialiseDotenv` — never a hand-formatted line. `merged` starts from
 * `readEnvFile()`, so a key the body does not mention keeps its existing
 * line untouched (an edit, not a rewrite — acceptance criterion 3), and
 * every validation failure returns before `merged` is even built, so a
 * refused request writes nothing (acceptance criterion 2).
 */
export function applyConfigUpdate(rawBody: unknown): ConfigUpdateResult {
  if (!isRecord(rawBody)) {
    return refused('request body must be a JSON object of preflight fields');
  }

  const updates: Partial<Record<PreflightKey, string>> = {};
  for (const [key, value] of Object.entries(rawBody)) {
    if (!PREFLIGHT_KEY_SET.has(key)) {
      return refused(unknownFieldMessage(key));
    }
    if (typeof value !== 'string') {
      return refused(`${key} must be a string, got ${JSON.stringify(value)}`);
    }
    updates[key as PreflightKey] = value;
  }

  if (updates.GATE_THRESHOLD !== undefined) {
    const problem = validateGateThreshold(updates.GATE_THRESHOLD);
    if (problem !== null) return refused(problem);
  }
  if (updates.PIPELINE_CONCURRENCY !== undefined) {
    const problem = validateConcurrency(updates.PIPELINE_CONCURRENCY);
    if (problem !== null) return refused(problem);
  }
  if (updates.DATA_DIR !== undefined) {
    const problem = validateDataDir(updates.DATA_DIR);
    if (problem !== null) return refused(problem);
  }
  if (updates.GROUND_TRUTH_DIR !== undefined) {
    const problem = validateGroundTruthDir(updates.GROUND_TRUTH_DIR);
    if (problem !== null) return refused(problem);
  }

  const merged = { ...readEnvFile(), ...updates };
  writeFileSync(envPath, serialiseDotenv(resolvePreflight(merged, {})), 'utf8');

  return { ok: true, body: buildConfigView() };
}
