import { spawn, type ChildProcess } from 'node:child_process';
import { isDocId } from '../contracts/doc-id.ts';
import { repoRoot } from '../meta/env.ts';
import { SHELL_SAFE_PATTERN } from '../meta/smoke.ts';
import type { AcquireResult, RunLock } from './server.ts';

/**
 * `src/console/runner.ts` — OC-04.
 *
 * The fixed command allowlist, typed argument construction, and the
 * spawn/stream/cancel mechanics behind `POST /api/run` and `DELETE /api/run`
 * in `src/console/server.ts`. Nothing here accepts a shell string, a flag
 * array, or a path from the client — every command is a hardcoded key, and
 * every argument is built server-side from a typed field.
 */

// ---- The allowlist --------------------------------------------------------

export const COMMAND_KEYS = [
  'doctor',
  'smoke',
  'llm:probe',
  'generate:corpus',
  'fetch:corpus',
  'assign:splits',
  'validate:golden',
  'pipeline',
  'demo',
  'demo:mini',
  'eval',
  'queue',
  'explain',
  'reset',
] as const;

export type CommandKey = (typeof COMMAND_KEYS)[number];

const COMMAND_KEY_SET: ReadonlySet<string> = new Set(COMMAND_KEYS);

export function isCommandKey(value: unknown): value is CommandKey {
  return typeof value === 'string' && COMMAND_KEY_SET.has(value);
}

// ---- Typed argument construction ------------------------------------------

/** A bare adapter name — `local`, `ollama`, `llama-cpp`, `fixture`, and so on. */
const ADAPTER_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

export type BuildArgsResult =
  | { readonly ok: true; readonly command: CommandKey; readonly args: readonly string[] }
  | { readonly ok: false; readonly message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function accepted(command: CommandKey, args: readonly string[]): BuildArgsResult {
  return { ok: true, command, args };
}

function refused(message: string): BuildArgsResult {
  return { ok: false, message };
}

function buildAdapterArgs(command: CommandKey, adapter: unknown): BuildArgsResult {
  if (adapter === undefined) return accepted(command, []);
  if (typeof adapter !== 'string' || !ADAPTER_PATTERN.test(adapter)) {
    return refused(
      `invalid adapter ${JSON.stringify(adapter)} — expected a bare token (A-Z a-z 0-9 . _ -)`,
    );
  }
  return accepted(command, [`--adapter=${adapter}`]);
}

/**
 * `--split=dev` is the only reachable split from this route. `--split=test`
 * is issue 05's job, behind its own typed-confirmation panel — a client that
 * asks for anything else is refused here, before a process is ever spawned.
 */
function buildEvalArgs(body: Record<string, unknown>): BuildArgsResult {
  const { split, sweep } = body;
  if (split !== undefined && split !== 'dev') {
    return refused(
      `--split=${JSON.stringify(split)} is not reachable here — only dev and --sweep are; ` +
        'the test split is issue 05.',
    );
  }
  if (sweep !== undefined && typeof sweep !== 'boolean') {
    return refused('sweep must be a boolean');
  }
  const args = ['--split=dev'];
  if (sweep === true) args.push('--sweep');
  return accepted('eval', args);
}

function buildExplainArgs(body: Record<string, unknown>): BuildArgsResult {
  const { docId } = body;
  if (typeof docId !== 'string' || !isDocId(docId)) {
    return refused(
      `invalid doc id ${JSON.stringify(docId)} — expected a simple filename token ` +
        '(A-Z a-z 0-9 . _ -, starting alphanumeric)',
    );
  }
  return accepted('explain', [docId]);
}

/** `--yes` reaches the script only because the operator typed it — never a default. */
function buildResetArgs(body: Record<string, unknown>): BuildArgsResult {
  return accepted('reset', body.yes === true ? ['--yes'] : []);
}

function buildArgsForCommand(command: CommandKey, body: Record<string, unknown>): BuildArgsResult {
  switch (command) {
    case 'pipeline':
    case 'demo':
    case 'demo:mini':
      return buildAdapterArgs(command, body.adapter);
    case 'eval':
      return buildEvalArgs(body);
    case 'explain':
      return buildExplainArgs(body);
    case 'reset':
      return buildResetArgs(body);
    case 'doctor':
    case 'smoke':
    case 'llm:probe':
    case 'generate:corpus':
    case 'fetch:corpus':
    case 'assign:splits':
    case 'validate:golden':
    case 'queue':
      // "As named" (issue 04): no client-controllable arguments at all. In
      // particular the `--overwrite-human-*` flags are never reachable —
      // PRD § Non-negotiable invariants, item 4 — because this branch never
      // reads another field off the body no matter what the client sends.
      return accepted(command, []);
  }
}

/**
 * The client sends `{ command: "explain", docId: "syn-1-000" }`, never
 * `{ args: [...] }`. This is the only place a request body becomes an argv:
 * every value is validated by shape before it can become a token, and every
 * constructed token is re-checked against `SHELL_SAFE_PATTERN` as a second,
 * independent boundary before `startCommand` ever spawns anything.
 */
export function buildRunArgs(rawBody: unknown): BuildArgsResult {
  const body = isRecord(rawBody) ? rawBody : {};
  const { command } = body;
  if (!isCommandKey(command)) {
    return refused(`unknown command ${JSON.stringify(command ?? null)} — not in the allowlist`);
  }

  const result = buildArgsForCommand(command, body);
  if (!result.ok) return result;

  const unsafe = result.args.filter((arg) => !SHELL_SAFE_PATTERN.test(arg));
  if (unsafe.length > 0) {
    return refused(`unsafe argument(s): ${unsafe.map((arg) => JSON.stringify(arg)).join(', ')}`);
  }
  return result;
}

// ---- Spawn, stream, cancel --------------------------------------------------

export interface RunExitResult {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly cancelled: boolean;
}

export interface RunHandlers {
  onLine(stream: 'stdout' | 'stderr', line: string): void;
  onExit(result: RunExitResult): void;
  onSpawnError(message: string): void;
}

export interface RunHandle {
  readonly command: string;
  cancel(): void;
}

export type StartCommandResult =
  | { readonly ok: true; readonly handle: RunHandle }
  | Extract<AcquireResult, { ok: false }>;

interface LineEmitter {
  push(chunk: string): void;
  flush(): void;
}

function createLineEmitter(onLine: (line: string) => void): LineEmitter {
  let buffer = '';
  const emit = (raw: string): void => onLine(raw.endsWith('\r') ? raw.slice(0, -1) : raw);
  return {
    push(chunk: string): void {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        emit(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
      }
    },
    flush(): void {
      if (buffer === '') return;
      emit(buffer);
      buffer = '';
    },
  };
}

/**
 * Kill a spawned command and everything under it.
 *
 * `startCommand` below spawns through `shell: true` — required so `pnpm`
 * resolves as the `.cmd` shim on Windows, same rationale as
 * `src/meta/smoke.ts`'s `run()` — so `child.pid` names the shell, not the
 * script. `child.kill()` alone would leave the shell's descendants (`pnpm`
 * itself, then `tsx`, then whatever `tsx` spawns) running: `taskkill /T`
 * walks the whole tree on Windows; on POSIX, `detached: true` at spawn time
 * makes the child the leader of its own process group, so signalling the
 * negative pid reaches the whole group.
 */
export function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;

  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
    killer.on('error', () => {
      // Best-effort: nothing more to do if `taskkill` itself is unavailable.
    });
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    return;
  }
  setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }, 2000).unref();
}

/**
 * Acquire the run lock, spawn `pnpm --silent <command> ...args`, and stream
 * its output line by line. The lock releases exactly once, from whichever of
 * `close`/`error` fires first — never from the caller — so a crashed or
 * cancelled run can never leave the console permanently locked.
 */
export function startCommand(
  command: CommandKey,
  args: readonly string[],
  runLock: RunLock,
  handlers: RunHandlers,
  overrides: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
): StartCommandResult {
  const acquired = runLock.acquire(command);
  if (!acquired.ok) return acquired;

  const tokens = ['pnpm', '--silent', command, ...args];
  const unsafe = tokens.filter((token) => !SHELL_SAFE_PATTERN.test(token));
  if (unsafe.length > 0) {
    runLock.release();
    // Unreachable via the API — `buildRunArgs` already validated every
    // token. A future caller that skips it should fail loudly, not spawn.
    throw new Error(`refusing to spawn shell-unsafe argument(s): ${unsafe.join(', ')}`);
  }

  let cancelled = false;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    runLock.release();
  };

  const child = spawn(tokens.join(' '), {
    cwd: overrides.cwd ?? repoRoot,
    // AMT-61 / BL-A1: piped stdio is exactly auto-detect's ASCII trigger, and
    // this streamed run log is served to a browser that renders UTF-8 fine —
    // pinning utf8 here is what keeps the console from mangling its own output.
    env: { ...(overrides.env ?? process.env), OUTPUT_ENCODING: 'utf8' },
    shell: true,
    windowsHide: true,
    detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const stdout = createLineEmitter((line) => handlers.onLine('stdout', line));
  const stderr = createLineEmitter((line) => handlers.onLine('stderr', line));
  child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));

  child.on('error', (error: Error) => {
    release();
    handlers.onSpawnError(error.message);
  });

  child.on('close', (code, signal) => {
    stdout.flush();
    stderr.flush();
    release();
    handlers.onExit({ code, signal, cancelled });
  });

  return {
    ok: true,
    handle: {
      command,
      cancel(): void {
        if (cancelled) return;
        cancelled = true;
        killTree(child);
      },
    },
  };
}
