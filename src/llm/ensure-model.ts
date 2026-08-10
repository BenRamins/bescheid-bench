import { spawn } from 'node:child_process';
import {
  enumerateBackends,
  resolveBackend,
  WrongModelLoaded,
  type ResolveOptions,
  type ResolvedBackend,
} from './resolve.ts';

/**
 * `ensureModel(modelId)` — the model swap as a capability, R0.T8.
 *
 * Run 2 is two phases with one model between them: a vision model transcribes
 * every page in phase A, then an extraction model reads the text in phase B.
 * Loading a 35B GGUF is minutes of disk, so the swap happens exactly once and
 * only if it has to.
 *
 * Three things make this harder than "run the CLI and carry on":
 *
 * - **The port moves.** `unsloth run` assigns the next free port rather than
 *   reusing the old one, so the endpoint resolved before a swap is stale after
 *   it. Resolution is redone from scratch, never patched.
 * - **The CLI may not be there.** A machine driving Studio through its GUI has
 *   no `unsloth` on `PATH`. That is not a reason to end an unattended run: the
 *   fallback prints one clearly-formatted instruction and *waits*, polling for
 *   the model to appear, because a human walking past and clicking Load is a
 *   perfectly good way for this to succeed.
 * - **It may already be loaded.** `unsloth run` adds a server rather than
 *   replacing one, so on a machine where both models are already up this whole
 *   function is a single `GET /v1/models` and a return. That is the common case
 *   and it must cost nothing.
 *
 * What it never does is proceed on a mismatch. Loading model B and then talking
 * to model A is precisely the failure R0 exists to prevent, so the post-swap
 * assertion raises `WrongModelLoaded` rather than accepting whatever answered.
 */

export type EnsureOutcome =
  /** Already serving it. No CLI call, no wait. */
  | 'already-loaded'
  /** `unsloth run` loaded it and re-resolution confirmed the id. */
  | 'swapped'
  /** The CLI could not do it, but the model appeared while we waited. */
  | 'loaded-by-hand'
  /** It never appeared. The caller skips the stories that need it, by name. */
  | 'unavailable';

export interface EnsureResult {
  readonly outcome: EnsureOutcome;
  readonly modelId: string;
  readonly backend: ResolvedBackend | null;
  /** One line, suitable for a run log. Always says what happened and why. */
  readonly detail: string;
}

export interface EnsureOptions extends ResolveOptions {
  /** Injected by the tests. Returns false when the CLI is absent or failed. */
  runCli?: ((modelId: string) => Promise<boolean>) | undefined;
  /** Injected by the tests so the suite never waits 30 minutes. */
  sleep?: ((ms: number) => Promise<void>) | undefined;
  pollIntervalMs?: number | undefined;
  pollTimeoutMs?: number | undefined;
  /** Where the standing instruction goes. Defaults to stderr. */
  announce?: ((message: string) => void) | undefined;
}

const POLL_INTERVAL_MS = 30_000;
const POLL_TIMEOUT_MS = 30 * 60_000;

/** True when the endpoint list already carries `modelId` as served. */
async function loadedBackend(
  modelId: string,
  options: ResolveOptions,
): Promise<ResolvedBackend | null> {
  try {
    return await resolveBackend(modelId, options);
  } catch {
    return null;
  }
}

/**
 * Shell out to `unsloth run <modelId>`.
 *
 * Detached and unwatched on purpose: the CLI stays in the foreground serving the
 * model it just loaded, so waiting for it to exit would wait forever. The
 * question "did it work" is answered by re-resolving the endpoint, not by an
 * exit code — which is also the only answer that survives the port moving.
 */
async function runUnslothCli(modelId: string): Promise<boolean> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('unsloth', ['run', modelId], {
        detached: true,
        stdio: 'ignore',
        shell: process.platform === 'win32',
      });
    } catch {
      resolve(false);
      return;
    }
    child.once('error', () => resolve(false));
    child.once('spawn', () => {
      child.unref();
      resolve(true);
    });
  });
}

function instruction(modelId: string): string {
  return [
    '',
    '  ┌────────────────────────────────────────────────────────────────────┐',
    '  │  ACTION NEEDED — the run is waiting, not stopped.                  │',
    '  └────────────────────────────────────────────────────────────────────┘',
    `  Load this model in Unsloth Studio, or run it from a terminal:`,
    '',
    `      unsloth run ${modelId}`,
    '',
    '  Polling every 30s for up to 30 minutes. If it does not appear, the',
    '  stories that need it are skipped by name and the rest of the run',
    '  continues — nothing here halts.',
    '',
  ].join('\n');
}

export async function ensureModel(
  modelId: string,
  options: EnsureOptions = {},
): Promise<EnsureResult> {
  if (modelId === '') {
    return {
      outcome: 'unavailable',
      modelId,
      backend: null,
      detail: 'no model id was configured, so there is nothing to ensure',
    };
  }

  const already = await loadedBackend(modelId, options);
  if (already !== null) {
    return {
      outcome: 'already-loaded',
      modelId,
      backend: already,
      detail: `${modelId} is already served by ${already.baseUrl} (via ${already.via})`,
    };
  }

  const runCli = options.runCli ?? runUnslothCli;
  const started = await runCli(modelId);

  if (started) {
    // Re-resolve from scratch: the port this model landed on is not the port
    // anything was on before, and a patched-up base URL would be a guess.
    const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
    const interval = options.pollIntervalMs ?? POLL_INTERVAL_MS;
    const deadline = options.pollTimeoutMs ?? POLL_TIMEOUT_MS;

    for (let waited = 0; waited <= deadline; waited += interval) {
      const backend = await loadedBackend(modelId, options);
      if (backend !== null) {
        // The assertion the whole story turns on. `resolveBackend` matched on
        // the id, so a mismatch here means the endpoint changed what it serves
        // between resolving and asserting — raise rather than proceed.
        const probes = await enumerateBackends({ ...options, preferredBaseUrl: backend.baseUrl });
        const serving = probes
          .find((probe) => probe.baseUrl === backend.baseUrl)
          ?.models.find((model) => model.loaded === true)?.id;
        if (serving !== undefined && serving !== modelId) {
          throw new WrongModelLoaded(modelId, serving, backend.baseUrl);
        }
        return {
          outcome: 'swapped',
          modelId,
          backend,
          detail: `unsloth run ${modelId} → ${backend.baseUrl} (via ${backend.via})`,
        };
      }
      if (waited + interval > deadline) break;
      await sleep(interval);
    }
  }

  // Either the CLI is not there, or it started something that never showed up.
  // Same remedy either way, and it is a human's to apply.
  (options.announce ?? ((message: string) => process.stderr.write(`${message}\n`)))(
    instruction(modelId),
  );

  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const interval = options.pollIntervalMs ?? POLL_INTERVAL_MS;
  const deadline = options.pollTimeoutMs ?? POLL_TIMEOUT_MS;

  for (let waited = 0; waited <= deadline; waited += interval) {
    const backend = await loadedBackend(modelId, options);
    if (backend !== null) {
      return {
        outcome: 'loaded-by-hand',
        modelId,
        backend,
        detail: `${modelId} appeared at ${backend.baseUrl} after ${Math.round(waited / 1000)}s of polling`,
      };
    }
    if (waited + interval > deadline) break;
    await sleep(interval);
  }

  return {
    outcome: 'unavailable',
    modelId,
    backend: null,
    detail:
      `${modelId} did not appear within ${Math.round(deadline / 60_000)} minutes` +
      (started ? ' after `unsloth run` was invoked' : ' and the `unsloth` CLI could not be started'),
  };
}
