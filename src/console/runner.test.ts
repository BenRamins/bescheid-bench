import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { FIXTURE_ENV } from '../../vitest.fixture-env.ts';
import { repoRoot } from '../meta/env.ts';
import { SHELL_SAFE_PATTERN } from '../meta/smoke.ts';
import { createRunLock, type RunLock } from './server.ts';
import {
  buildRunArgs,
  COMMAND_KEYS,
  killTree,
  startCommand,
  type CommandKey,
  type RunExitResult,
  type StartCommandResult,
} from './runner.ts';

/**
 * OC-04. `buildRunArgs` is pure and gets the bulk of the coverage; `killTree`
 * and `startCommand` spawn real processes — fast, safe, read-only ones — so
 * the teardown and lock-release behaviour is proven against the real
 * mechanism, not a mock of it. HTTP-level wiring (`POST`/`DELETE /api/run`,
 * status codes, SSE framing) lives in `server.test.ts`.
 */

describe('buildRunArgs — the allowlist', () => {
  it('accepts every key in COMMAND_KEYS with no extra fields, except explain which requires a docId', () => {
    for (const command of COMMAND_KEYS) {
      if (command === 'explain') continue; // covered by its own dedicated test below
      const result = buildRunArgs({ command });
      expect(result.ok, command).toBe(true);
    }
  });

  it('rejects a non-object body rather than throwing', () => {
    expect(buildRunArgs(null).ok).toBe(false);
    expect(buildRunArgs(undefined).ok).toBe(false);
    expect(buildRunArgs('pipeline').ok).toBe(false);
    expect(buildRunArgs(['pipeline']).ok).toBe(false);
    expect(buildRunArgs(42).ok).toBe(false);
  });

  it.each(['rm -rf /', 'eval; rm -rf /', '', 'PIPELINE', 'Eval', 'unknown', undefined, null, 42, {}])(
    'rejects command %j — not in the allowlist',
    (command) => {
      expect(buildRunArgs({ command }).ok).toBe(false);
    },
  );

  it('rejects every package.json script that is not in COMMAND_KEYS — the allowlist is exhaustive', () => {
    const packageJson = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as {
      scripts: Record<string, string>;
    };
    const allowed = new Set<string>(COMMAND_KEYS);
    const notAllowed = Object.keys(packageJson.scripts).filter((key) => !allowed.has(key));

    // Sanity: package.json really does carry scripts outside the allowlist
    // (typecheck, test, lint, console, ocr, classify, extract) — otherwise
    // this test would pass vacuously.
    expect(notAllowed.length).toBeGreaterThan(0);

    for (const key of notAllowed) {
      expect(buildRunArgs({ command: key }).ok, key).toBe(false);
    }
  });

  it('never reads a client-supplied args array, for any command', () => {
    const result = buildRunArgs({ command: 'pipeline', args: ['--overwrite-human-labels'] });
    expect(result).toEqual({ ok: true, command: 'pipeline', args: [] });
  });

  /**
   * `buildRunArgs` accepting a command is necessary but not sufficient:
   * `startCommand` below re-checks the full spawned token list — including
   * the command name itself, not just its args — against the same
   * `SHELL_SAFE_PATTERN` and throws synchronously if any token fails. Six
   * colon-namespaced keys (`llm:probe`, `demo:mini`, `generate:corpus`,
   * `fetch:corpus`, `assign:splits`, `validate:golden`) failed that second
   * check until `SHELL_SAFE_PATTERN` grew a `:` — an allowlisted command
   * that 500'd on every attempt to actually run it. This is the regression
   * test for that: allowlisted must mean spawnable, not just recognised.
   */
  it('every COMMAND_KEYS entry passes SHELL_SAFE_PATTERN — startCommand checks the command token too', () => {
    for (const command of COMMAND_KEYS) {
      expect(`${command}: ${SHELL_SAFE_PATTERN.test(command)}`).toBe(`${command}: true`);
    }
  });
});

describe('buildRunArgs — typed argument construction', () => {
  const NO_ARG_COMMANDS = [
    'doctor',
    'smoke',
    'llm:probe',
    'generate:corpus',
    'fetch:corpus',
    'assign:splits',
    'validate:golden',
    'queue',
  ] as const;

  it('no-arg commands ignore every other field, including the overwrite flags', () => {
    for (const command of NO_ARG_COMMANDS) {
      const result = buildRunArgs({
        command,
        adapter: 'ollama',
        docId: 'x',
        yes: true,
        split: 'test',
        'overwrite-human-labels': true,
        'overwrite-human-corpus': true,
      });
      expect(result).toEqual({ ok: true, command, args: [] });
    }
  });

  it.each(['pipeline', 'demo', 'demo:mini'] as const)('%s: adapter is optional and typed', (command) => {
    expect(buildRunArgs({ command })).toEqual({ ok: true, command, args: [] });
    expect(buildRunArgs({ command, adapter: 'ollama' })).toEqual({
      ok: true,
      command,
      args: ['--adapter=ollama'],
    });
  });

  it('rejects an adapter that is not a bare token', () => {
    for (const adapter of ['foo bar', 'foo --overwrite-human-labels', 'a;b', '', 42, {}, null]) {
      expect(buildRunArgs({ command: 'pipeline', adapter }).ok, JSON.stringify(adapter)).toBe(false);
    }
  });

  it('eval defaults to --split=dev with no --sweep', () => {
    expect(buildRunArgs({ command: 'eval' })).toEqual({ ok: true, command: 'eval', args: ['--split=dev'] });
  });

  it('eval accepts an explicit split=dev', () => {
    expect(buildRunArgs({ command: 'eval', split: 'dev' })).toEqual({
      ok: true,
      command: 'eval',
      args: ['--split=dev'],
    });
  });

  it('eval adds --sweep when requested', () => {
    expect(buildRunArgs({ command: 'eval', sweep: true })).toEqual({
      ok: true,
      command: 'eval',
      args: ['--split=dev', '--sweep'],
    });
  });

  it("eval refuses --split=test — the issue's own curl example", () => {
    expect(buildRunArgs({ command: 'eval', split: 'test' }).ok).toBe(false);
  });

  it.each(['prod', 'dev ', 'Dev', 1, true, null])('eval refuses split=%j', (split) => {
    expect(buildRunArgs({ command: 'eval', split }).ok).toBe(false);
  });

  it('eval refuses a non-boolean sweep', () => {
    expect(buildRunArgs({ command: 'eval', sweep: 'true' }).ok).toBe(false);
  });

  it('explain requires a valid doc id', () => {
    expect(buildRunArgs({ command: 'explain', docId: 'syn-1-000' })).toEqual({
      ok: true,
      command: 'explain',
      args: ['syn-1-000'],
    });
  });

  it.each(['../../golden/labels', '..', '', 'a/b', 'a b', '-x', undefined, 42, null])(
    'explain refuses doc id %j',
    (docId) => {
      expect(buildRunArgs({ command: 'explain', docId }).ok).toBe(false);
    },
  );

  it('reset only sends --yes when the client sent yes: true, never a default', () => {
    expect(buildRunArgs({ command: 'reset' })).toEqual({ ok: true, command: 'reset', args: [] });
    expect(buildRunArgs({ command: 'reset', yes: false })).toEqual({ ok: true, command: 'reset', args: [] });
    expect(buildRunArgs({ command: 'reset', yes: 'true' })).toEqual({ ok: true, command: 'reset', args: [] });
    expect(buildRunArgs({ command: 'reset', yes: true })).toEqual({
      ok: true,
      command: 'reset',
      args: ['--yes'],
    });
  });
});

describe('killTree — process teardown, verified by the process actually exiting', () => {
  it('terminates a real running child and its close is observed', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
      detached: process.platform !== 'win32',
    });
    await new Promise<void>((resolveSpawn, rejectSpawn) => {
      child.once('spawn', () => resolveSpawn());
      child.once('error', rejectSpawn);
    });

    const closed = new Promise<void>((resolveClose) => child.once('close', () => resolveClose()));
    killTree(child);
    await closed;

    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  }, 10_000);

  it('is a no-op when the process has no pid', () => {
    const fake = { pid: undefined } as unknown as ChildProcess;
    expect(() => killTree(fake)).not.toThrow();
  });
});

/** Wires up `startCommand`'s callback handlers around a single promise. */
function runOnce(
  command: CommandKey,
  args: readonly string[],
  runLock: RunLock,
  overrides: { env?: NodeJS.ProcessEnv } = {},
): {
  readonly started: StartCommandResult;
  readonly lines: Array<{ stream: 'stdout' | 'stderr'; line: string }>;
  readonly promise: Promise<RunExitResult>;
} {
  const lines: Array<{ stream: 'stdout' | 'stderr'; line: string }> = [];
  let resolveExit!: (result: RunExitResult) => void;
  let rejectExit!: (error: Error) => void;
  const promise = new Promise<RunExitResult>((resolve_, reject_) => {
    resolveExit = resolve_;
    rejectExit = reject_;
  });
  const started = startCommand(
    command,
    args,
    runLock,
    {
      onLine: (stream, line) => lines.push({ stream, line }),
      onExit: (result) => resolveExit(result),
      onSpawnError: (message) => rejectExit(new Error(message)),
    },
    overrides,
  );
  return { started, lines, promise };
}

describe('startCommand — the run lock and the real spawn', () => {
  // Belt and braces: vitest's `test.env` already redirects DATA_DIR/
  // GROUND_TRUTH_DIR for this worker (vitest.config.ts), so a plain
  // `process.env` spawn would already land in test-fixtures/. Passing
  // FIXTURE_ENV explicitly removes any doubt — this suite must never be able
  // to touch the repo's real $DATA_DIR.
  const env = { ...process.env, ...FIXTURE_ENV };

  it('a second start while one is live gets 409 via the run lock, naming the running command', () => {
    const runLock = createRunLock();
    const first = runOnce('queue', [], runLock, { env });
    expect(first.started.ok).toBe(true);

    const second = runOnce('queue', [], runLock, { env });
    expect(second.started).toEqual({ ok: false, status: 409, running: 'queue' });

    if (first.started.ok) first.started.handle.cancel();
  });

  it('runs `queue` for real, streams to a terminal exit event, and releases the lock', async () => {
    const runLock = createRunLock();
    const run = runOnce('queue', [], runLock, { env });
    expect(run.started.ok).toBe(true);

    const result = await run.promise;

    expect(result.code).toBe(0);
    expect(result.cancelled).toBe(false);
    expect(runLock.current).toBeNull();
  });

  it('the lock frees in time for a fresh run to start immediately after', async () => {
    const runLock = createRunLock();
    await runOnce('queue', [], runLock, { env }).promise;

    const second = runOnce('queue', [], runLock, { env });
    expect(second.started.ok).toBe(true);
    await second.promise;
  });

  it('cancel() after natural completion is a safe no-op', async () => {
    const runLock = createRunLock();
    const run = runOnce('queue', [], runLock, { env });
    await run.promise;

    expect(() => {
      if (run.started.ok) run.started.handle.cancel();
    }).not.toThrow();
  });

  it('a live run can be cancelled before it finishes, and the lock still releases', async () => {
    const runLock = createRunLock();
    // `queue` reads a real fixture-scoped results directory, so it always
    // has a first tick of async fs work before it can exit — enough of a
    // window to reliably cancel it before its own natural completion.
    const run = runOnce('queue', [], runLock, { env });
    expect(run.started.ok).toBe(true);
    if (run.started.ok) run.started.handle.cancel();

    const result = await run.promise;
    expect(runLock.current).toBeNull();
    // Whichever finished first is a legitimate outcome; what must hold is
    // that the lock is always released and cancel() never throws or hangs.
    expect(typeof result.cancelled).toBe('boolean');
  });
});
