import { existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Finding llama.cpp's server without anyone having to write its port down.
 *
 * `llama-server` binds a port chosen at launch, and Unsloth Studio chooses a
 * fresh one every time it starts a model — the number survives only in the log
 * file's own name:
 *
 *     ~/.unsloth/studio/logs/llama-server/llama-1785575040-port-15357-try0.log
 *                                                    ^^^^^^^^^^^^^^^
 *
 * So a base URL pinned in `.env` is stale the next time Studio restarts, which
 * is the one failure mode that would make this adapter feel broken while being
 * perfectly correct. The port is *discovered* instead: read the log directory,
 * sort by the launch timestamp the filename carries, and ask each candidate
 * whether it is alive. A stale log for a server that has since exited is
 * skipped by the probe rather than trusted by its name.
 *
 * `LLAMACPP_BASE_URL` overrides the whole search for anyone running
 * `llama-server` themselves. It is read straight from the process environment
 * and is deliberately *not* a preflight key: `src/meta/config.ts` states that a
 * new backend is added in `src/llm/select.ts` and that the config file never
 * reopens for a swap, and an adapter that finds its own endpoint keeps that
 * promise. Nothing here is a secret, so nothing here needs self-healing.
 */

/** Where Unsloth Studio writes one log per `llama-server` launch. */
export const UNSLOTH_LOG_DIR = join(homedir(), '.unsloth', 'studio', 'logs', 'llama-server');

/**
 * llama.cpp's own default port, tried last.
 *
 * Someone running `llama-server` by hand leaves no Unsloth log at all, and
 * failing over to fixtures when a model is up on the documented default would
 * be a silently wrong answer about whether this run measured anything.
 */
export const LLAMACPP_DEFAULT_PORT = 8080;

const LOG_NAME = /^llama-(\d+)-port-(\d+)-try(\d+)\.log$/;

export interface PortCandidate {
  port: number;
  /** Unix seconds from the filename — the launch this log belongs to. */
  startedAt: number;
  attempt: number;
  source: string;
}

function mtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * Ports named by the log directory, newest launch first.
 *
 * Sorted on the filename's timestamp rather than on mtime: llama-server keeps
 * writing to a log after it starts, so mtime says "most recently *noisy*" where
 * the embedded stamp says "most recently *started*", and only the second one
 * answers the question. mtime breaks ties within a second, which is where two
 * `try0`/`try1` attempts of the same launch land.
 */
export function candidatePorts(dir: string = UNSLOTH_LOG_DIR): PortCandidate[] {
  if (!existsSync(dir)) return [];

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }

  const found: (PortCandidate & { modified: number })[] = [];
  for (const entry of entries) {
    const match = LOG_NAME.exec(entry);
    if (match === null) continue;
    const port = Number(match[2]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    found.push({
      port,
      startedAt: Number(match[1]),
      attempt: Number(match[3]),
      source: join(dir, entry),
      modified: mtime(join(dir, entry)),
    });
  }

  found.sort(
    (a, b) =>
      b.startedAt - a.startedAt ||
      b.modified - a.modified ||
      b.attempt - a.attempt ||
      a.port - b.port,
  );

  // One entry per port: a port reused across launches is the same server socket,
  // and probing it twice only doubles the wait when nothing is listening.
  const seen = new Set<number>();
  return found
    .filter((candidate) => !seen.has(candidate.port) && (seen.add(candidate.port), true))
    .map(({ modified: _modified, ...candidate }) => candidate);
}

export interface LlamaCppEndpoint {
  baseUrl: string;
  /** Whatever model the server has loaded — asked, never configured. */
  model: string;
  /** How the base URL was arrived at, for the operator reading a run log. */
  discoveredVia: string;
  /**
   * Tokens per slot, or `null` if the server would not say.
   *
   * Surfaced because it is the one server-side limit that can stop a *document*
   * rather than the run: llama-server refuses a request longer than this with
   * `exceed_context_size_error` — verified, it does not silently truncate — and
   * a reader who can see "4096" next to the model name can work out for
   * themselves that a ten-page Bescheid will not fit. Roughly 3.8 characters
   * per token on German administrative prose.
   */
  contextTokens: number | null;
}

/** Tokens per slot from `/props`. Absent is not an error; the run works either way. */
export async function readContextSize(baseUrl: string, timeoutMs = 1500): Promise<number | null> {
  try {
    const response = await fetch(new URL('/props', baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { default_generation_settings?: { n_ctx?: unknown } };
    const n = body.default_generation_settings?.n_ctx;
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Ask a candidate whether it is a live llama-server, and which model it holds.
 *
 * `/v1/models` is both the liveness probe and the model-name lookup, which is
 * why this adapter needs no `*_MODEL` setting: the answer to "which model" is
 * "whichever one is loaded", and any other answer would be a claim the result
 * files could not stand behind.
 */
export async function probeLlamaCpp(baseUrl: string, timeoutMs = 1500): Promise<string | null> {
  try {
    const response = await fetch(new URL('/v1/models', baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { data?: { id?: unknown }[] };
    const id = body.data?.[0]?.id;
    return typeof id === 'string' && id !== '' ? id : 'unknown (llama-server named no model)';
  } catch {
    return null;
  }
}

export interface DiscoverOptions {
  logDir?: string;
  timeoutMs?: number;
  /** Defaults to `process.env`; injected by the tests. */
  env?: NodeJS.ProcessEnv;
  /**
   * The last-resort port. Injected by the tests so the suite never depends on
   * whether this particular machine happens to have something on 8080.
   */
  defaultPort?: number;
}

/**
 * The first live llama-server, or `null` when there is none.
 *
 * Unreachable is a normal outcome, exactly as it is for Ollama: `select.ts`
 * carries the run on `FixtureAdapter` and says so rather than halting.
 */
export async function discoverLlamaCpp(
  options: DiscoverOptions = {},
): Promise<LlamaCppEndpoint | null> {
  const env = options.env ?? process.env;
  const timeoutMs = options.timeoutMs ?? 1500;

  const found = async (
    baseUrl: string,
    model: string,
    discoveredVia: string,
  ): Promise<LlamaCppEndpoint> => ({
    baseUrl,
    model,
    discoveredVia,
    contextTokens: await readContextSize(baseUrl, timeoutMs),
  });

  const override = env.LLAMACPP_BASE_URL;
  if (override !== undefined && override !== '') {
    const model = await probeLlamaCpp(override, timeoutMs);
    return model === null ? null : found(override, model, 'LLAMACPP_BASE_URL');
  }

  for (const candidate of candidatePorts(options.logDir)) {
    const baseUrl = `http://127.0.0.1:${candidate.port}`;
    const model = await probeLlamaCpp(baseUrl, timeoutMs);
    if (model !== null) return found(baseUrl, model, candidate.source);
  }

  const defaultPort = options.defaultPort ?? LLAMACPP_DEFAULT_PORT;
  const fallback = `http://127.0.0.1:${defaultPort}`;
  const model = await probeLlamaCpp(fallback, timeoutMs);
  return model === null
    ? null
    : found(fallback, model, `llama.cpp default port ${defaultPort}`);
}
