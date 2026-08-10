import { spawnSync } from 'node:child_process';
import { repoRoot } from './env.ts';

/**
 * The smoke harness — F10 spec.
 *
 * `pnpm smoke` walks the seven steps of the 10-minute demo
 * script, in order, asserting on each. It is the only evidence an unattended run
 * can leave that the artefact is *presentable* rather than merely green: a suite
 * proves the parts work, this proves the walk-through works.
 *
 * Failure output names the step number and the assertion that failed, because a
 * smoke run that says "failed" and nothing else costs more time than it saves.
 */

export interface Assertion {
  what: string;
  check(output: CommandOutput): boolean;
}

export interface CommandOutput {
  stdout: string;
  stderr: string;
  combined: string;
  status: number;
  lines: string[];
}

export interface SmokeStep {
  n: number;
  title: string;
  say?: string;
  /**
   * The command to run as argv, or omitted when the step inspects state
   * directly. An array rather than a string so that a value interpolated into a
   * step — in practice a `doc_id` read back out of a result file — is a single
   * argument by construction and cannot become shell syntax. See `run`.
   */
  command?: readonly string[];
  /**
   * Produce the output to assert on without spawning anything. Demo step 6 is
   * "show the persisted result", and reading the file is a truer form of that
   * assertion than shelling out to `cat` — which is also the only form that
   * behaves the same on every platform.
   */
  produce?: () => CommandOutput;
  assertions: Assertion[];
}

export interface StepResult {
  step: SmokeStep;
  output: CommandOutput;
  failures: string[];
  ms: number;
}

/** Line splitting shared by both paths, so an assertion means the same thing. */
export function splitLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line !== '');
}

/** Wrap already-captured text as a CommandOutput. */
export function asOutput(stdout: string, status = 0): CommandOutput {
  return {
    stdout,
    stderr: '',
    combined: stdout,
    status,
    lines: splitLines(stdout),
  };
}

/**
 * Arguments must be inert as shell syntax.
 *
 * Two of the smoke steps interpolate a `doc_id` read back out of
 * `$DATA_DIR/results/*.json`. In run 1 that value came from a manifest this repo
 * generated; in run 2 the manifest is hand-curated, possibly by a third party,
 * and `spawnSync` below runs through a shell. A `doc_id` of
 * `x & curl … | sh` would otherwise be arbitrary code execution as the
 * developer — and `.github/workflows/eval.yml` runs `pnpm smoke`, so it would be
 * RCE in CI on any PR touching `manifest.json` once that workflow is enabled.
 *
 * `ManifestRowSchema` now constrains `doc_id` to the same shape, so this is the
 * second of two independent boundaries rather than the only one.
 */
/**
 * A bare token: no whitespace, and none of `& | ; < > $ \` ( ) ' " \ * ? ~ ! ^ %`
 * — so joining these with spaces cannot produce shell syntax under either
 * `cmd.exe` or `sh`. Up to two leading dashes are allowed because the steps pass
 * real flags (`--silent`, `--split=dev`). `:` is allowed too — it has no shell
 * meaning under either shell — because `src/console/runner.ts` (OC-04) reuses
 * this same pattern to validate the pnpm script name itself, and six of
 * `COMMAND_KEYS` are colon-namespaced (`llm:probe`, `demo:mini`,
 * `generate:corpus`, `fetch:corpus`, `assign:splits`, `validate:golden`).
 * Without it, `startCommand` threw synchronously on every one of those six —
 * an already-allowlisted command that could never actually be spawned.
 *
 * Flag *injection* is a separate concern and is not this pattern's job: the only
 * interpolated value is a `doc_id`, and `DocIdSchema` already forbids a leading
 * dash as well as `=` and `/` entirely, so an untrusted value cannot become a
 * flag. Trying to enforce that here too is what previously made this reject
 * every legitimate flag in the step list.
 */
export const SHELL_SAFE_PATTERN = /^-{0,2}[A-Za-z0-9][A-Za-z0-9._\-=/:]*$/;

export function run(command: readonly string[], env: NodeJS.ProcessEnv = {}): CommandOutput {
  const unsafe = command.filter((arg) => !SHELL_SAFE_PATTERN.test(arg));
  if (unsafe.length > 0) {
    throw new Error(
      `refusing to run a command with shell-unsafe arguments: ${unsafe.map((a) => JSON.stringify(a)).join(', ')}`,
    );
  }

  // `shell: true` stays deliberately. `pnpm` on Windows is a `.cmd` shim and
  // Node refuses to spawn one without a shell, so dropping it would mean smoke
  // no longer walks the `pnpm <command>` surface the README documents — which is
  // the whole point of the harness. The allowlist above is what makes it safe;
  // every argument is a bare token, so joining cannot produce shell syntax.
  const result = spawnSync(command.join(' '), {
    cwd: repoRoot,
    shell: true,
    encoding: 'utf8',
    // AMT-61 / BL-A1: piped stdio is the ASCII auto-detect trigger, and every
    // assertion below expects the canonical UTF-8 rendering (`§ 355`, `← lowest`)
    // on every platform. Placed before `...env` so an individual step can still
    // opt into ASCII deliberately.
    env: { ...process.env, OUTPUT_ENCODING: 'utf8', ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = result.stdout ?? '';
  const stderr = result.stderr ?? '';
  return {
    stdout,
    stderr,
    combined: `${stdout}\n${stderr}`,
    status: result.status ?? 1,
    lines: splitLines(stdout),
  };
}

export const exits = (code = 0): Assertion => ({
  what: `exits ${code}`,
  check: (output) => output.status === code,
});

export const stdoutContains = (needle: string): Assertion => ({
  what: `stdout contains ${JSON.stringify(needle)}`,
  check: (output) => output.stdout.includes(needle),
});

export const outputContains = (needle: string): Assertion => ({
  what: `output contains ${JSON.stringify(needle)}`,
  check: (output) => output.combined.includes(needle),
});

export const stdoutMatches = (pattern: RegExp, what: string): Assertion => ({
  what,
  check: (output) => pattern.test(output.stdout),
});

export const lineCountAtLeast = (n: number): Assertion => ({
  what: `prints at least ${n} lines`,
  check: (output) => output.lines.length >= n,
});

export const firstStdoutLineContains = (needle: string): Assertion => ({
  what: `first stdout line contains ${JSON.stringify(needle)}`,
  check: (output) => (output.lines[0] ?? '').includes(needle),
});

export const lastStdoutLineMatches = (pattern: RegExp, what: string): Assertion => ({
  what,
  check: (output) => pattern.test(output.lines[output.lines.length - 1] ?? ''),
});

export const pipeLineCount = (n: number): Assertion => ({
  what: `prints exactly ${n} markdown table lines`,
  check: (output) => output.lines.filter((line) => line.startsWith('|')).length === n,
});

export function runStep(step: SmokeStep, env: NodeJS.ProcessEnv = {}): StepResult {
  const started = Date.now();
  const output =
    step.produce !== undefined ? step.produce() : run(step.command ?? ['echo', 'no-command'], env);
  const failures = step.assertions
    .filter((assertion) => !assertion.check(output))
    .map((assertion) => assertion.what);
  return { step, output, failures, ms: Date.now() - started };
}

/** `--steps=1-4`, `--steps=5`, or absent for all of them. */
export function parseStepRange(value: string | undefined): (n: number) => boolean {
  if (value === undefined) return () => true;
  const range = /^(\d+)(?:-(\d+))?$/.exec(value.trim());
  if (range === null) return () => true;
  const from = Number(range[1]);
  const to = range[2] === undefined ? from : Number(range[2]);
  return (n) => n >= from && n <= to;
}
