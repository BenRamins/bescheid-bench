import { existsSync, readFileSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { flagNumber, flagString, parseArgs, type ParsedArgs } from '../meta/cli.ts';
import { repoRoot } from '../meta/env.ts';
import type { ResolvedConfig } from '../meta/config.ts';
import { buildBackendStatus } from './backend-status.ts';
import { applyConfigUpdate, buildConfigView } from './config-api.ts';
import { buildCorpusView } from './corpus-view.ts';
import { buildDocumentList, buildDocumentView } from './document-view.ts';
import { buildEvidence, renderEvidence } from './evidence-view.ts';
import { buildEvalLatest } from './metrics-view.ts';
import { buildQueueView } from './queue-view.ts';
import { buildRunArgs, startCommand, type RunHandle } from './runner.ts';
import { applySealRead, buildSealStatus } from './seal-view.ts';
import { buildSweepView } from './sweep-view.ts';

/**
 * `src/console/server.ts` — OC-01.
 *
 * The whole operator console process: a `node:http` server with no
 * dependencies, serving `src/console/public/` and a JSON API under `/api/`.
 * This slice adds exactly one API route (`GET /api/health`) and the
 * process-wide run lock every later view/action issue acquires around a
 * spawned command. No view, no command execution, no config write lives here
 * — the console PRD keeps those in later issues.
 */

export const DEFAULT_CONSOLE_PORT = 4174;
export const DEFAULT_CONSOLE_HOST = '127.0.0.1';

export interface ConsoleConfig {
  readonly host: string;
  readonly port: number;
}

/**
 * Thrown when the resolved host is anything but the hardcoded loopback
 * address. `localhost` and `::1` are refused too, not just real network
 * hosts: the only value that makes acceptance criterion 2 unambiguous
 * (`server.address().address === '127.0.0.1'`, no DNS resolution involved) is
 * the literal loopback address itself.
 */
export class NonLoopbackHostError extends Error {
  constructor(readonly host: string) {
    super(
      `refusing to bind host ${JSON.stringify(host)} — only ${DEFAULT_CONSOLE_HOST} is permitted. ` +
        'Repo guardrail: nothing public. Nothing was started.',
    );
    this.name = 'NonLoopbackHostError';
  }
}

function envString(env: NodeJS.ProcessEnv, key: string): string | undefined {
  const value = env[key];
  return value === undefined || value === '' ? undefined : value;
}

function parsePort(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

/** `--port`/`--host` beat `CONSOLE_PORT`/`CONSOLE_HOST` beat the defaults. */
export function resolveConsoleConfig(
  args: ParsedArgs = parseArgs(),
  env: NodeJS.ProcessEnv = process.env,
): ConsoleConfig {
  const portFallback = parsePort(envString(env, 'CONSOLE_PORT'), DEFAULT_CONSOLE_PORT);
  return {
    port: flagNumber(args, 'port', portFallback),
    host: flagString(args, 'host') ?? envString(env, 'CONSOLE_HOST') ?? DEFAULT_CONSOLE_HOST,
  };
}

/** Refuses anything but the hardcoded loopback address. */
export function assertLoopbackHost(host: string): void {
  if (host !== DEFAULT_CONSOLE_HOST) {
    throw new NonLoopbackHostError(host);
  }
}

// ---- The run lock -----------------------------------------------------

export interface RunLockState {
  readonly command: string;
  readonly startedAt: string;
}

export type AcquireResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 409; readonly running: string };

/**
 * The process-wide "one run at a time" slot (PRD § Non-negotiable invariants,
 * item 5): a single nullable current-run slot. This slice defines the slot
 * and its 409 semantics; issue 04 is the first caller that acquires it around
 * a spawned child process and releases it when the child exits.
 */
export interface RunLock {
  readonly current: RunLockState | null;
  acquire(command: string): AcquireResult;
  release(): void;
}

export function createRunLock(): RunLock {
  let current: RunLockState | null = null;
  return {
    get current(): RunLockState | null {
      return current;
    },
    acquire(command: string): AcquireResult {
      if (current !== null) {
        return { ok: false, status: 409, running: current.command };
      }
      current = { command, startedAt: new Date().toISOString() };
      return { ok: true };
    },
    release(): void {
      current = null;
    },
  };
}

// ---- Static files -------------------------------------------------------

export const PUBLIC_ROOT = resolve(repoRoot, 'src', 'console', 'public');

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

/**
 * Resolve a request pathname to a file under `PUBLIC_ROOT`, or `null` when it
 * would escape. `join` normalises `..` rather than rejecting it — the same
 * footgun `requireDocId` in `src/meta/cli.ts` exists to close for doc ids —
 * so containment is re-checked afterwards with the `relative()` shape
 * `scripts/reset.ts` uses to guard `$DATA_DIR`. That check is what actually
 * matters here: URL parsing normalises a *literal* `..` before this function
 * ever sees it, but a percent-encoded `%2e%2e` survives untouched, and
 * `join`'s own normalisation will happily walk it straight out of the root.
 */
export function resolvePublicPath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;

  const target = decoded === '/' ? 'index.html' : decoded;
  const candidate = join(PUBLIC_ROOT, target);
  const rel = relative(PUBLIC_ROOT, candidate);
  if (rel.startsWith('..') || isAbsolute(rel)) return null;
  return candidate;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function sendNotFound(res: ServerResponse): void {
  res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
  res.end('Not Found');
}

function serveStatic(pathname: string, res: ServerResponse): void {
  const filePath = resolvePublicPath(pathname);
  if (filePath === null || !existsSync(filePath) || !statSync(filePath).isFile()) {
    sendNotFound(res);
    return;
  }
  try {
    const body = readFileSync(filePath);
    const contentType = CONTENT_TYPES[extname(filePath)] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': contentType });
    res.end(body);
  } catch {
    sendNotFound(res);
  }
}

const PACKAGE_VERSION: string = (
  JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as { version: string }
).version;

function handleHealth(config: ResolvedConfig, res: ServerResponse): void {
  sendJson(res, 200, {
    ok: true,
    version: PACKAGE_VERSION,
    dataDir: config.dataDir,
    groundTruthDir: config.groundTruthDir,
  });
}

// ---- The config route -------------------------------------------------------

/**
 * `GET /api/config` — OC-02. Translates `buildConfigView`'s result into
 * HTTP. Called with no arguments, deliberately: it must read the *live*
 * `.env`/process environment on every request, not the `ResolvedConfig`
 * snapshot resolved once at server startup, or a write made through `PUT`
 * would never show up in the next `GET`.
 */
function handleConfigGet(res: ServerResponse): void {
  sendJson(res, 200, buildConfigView());
}

/** `PUT /api/config` — OC-02. Translates `applyConfigUpdate`'s result into HTTP. */
async function handleConfigPut(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const bodyResult = await readJsonBody(req);
  if (!bodyResult.ok) {
    sendJson(res, 400, { error: bodyResult.message });
    return;
  }
  const result = applyConfigUpdate(bodyResult.body);
  if (!result.ok) {
    sendJson(res, 400, { error: result.message });
    return;
  }
  sendJson(res, 200, result.body);
}

// ---- The backend status route ---------------------------------------------

/** `GET /api/backends` — OC-03. Translates `buildBackendStatus`'s result into HTTP. */
async function handleBackends(res: ServerResponse): Promise<void> {
  sendJson(res, 200, await buildBackendStatus());
}

// ---- The metrics view route ----------------------------------------------

/** `GET /api/eval/latest` — OC-06. Translates `buildEvalLatest`'s result into HTTP. */
function handleEvalLatest(config: ResolvedConfig, url: URL, res: ServerResponse): void {
  const result = buildEvalLatest(config, url.searchParams.get('split'));
  if (result.ok) {
    sendJson(res, 200, result.body);
    return;
  }
  if (result.status === 404) {
    sendJson(res, 404, { error: result.message, banner: result.banner });
    return;
  }
  sendJson(res, 400, { error: result.message });
}

// ---- The threshold sweep route ---------------------------------------------

/** `GET /api/eval/sweep` — OC-07. Translates `buildSweepView`'s result into HTTP. */
function handleEvalSweep(config: ResolvedConfig, url: URL, res: ServerResponse): void {
  const result = buildSweepView(config, url.searchParams.get('split'));
  if (result.ok) {
    sendJson(res, 200, result.body);
    return;
  }
  sendJson(res, 400, { error: result.message });
}

/**
 * `GET /api/evidence` — R7.
 *
 * The deferred M6.S3 report: every corpus separately, the threshold sweep, one
 * deadline derivation with its provisions, and one held document showing the
 * named sub-check that held it. Read entirely from committed run records —
 * nothing here calls a pipeline, a model or a backend.
 *
 * `?format=text` returns the same content as plain text, so the report can be
 * piped or pasted without a browser.
 */
function handleEvidence(config: ResolvedConfig, url: URL, res: ServerResponse): void {
  const body = buildEvidence(config);
  if (url.searchParams.get('format') === 'text') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(`${renderEvidence(body).join('\n')}\n`);
    return;
  }
  sendJson(res, 200, body);
}

// ---- The seal guard route ---------------------------------------------------

/** `GET /api/seal` — OC-05. Read-only: `readSeal()`'s status, before anything is offered. */
function handleSealStatus(res: ServerResponse): void {
  sendJson(res, 200, buildSealStatus());
}

/**
 * `POST /api/seal/read` — OC-05. The one console route that can increment
 * `test_reads`. `applySealRead` re-validates the typed flag server-side —
 * the disabled-button gating in `seal.js` is UX, not the security boundary.
 */
async function handleSealRead(req: IncomingMessage, config: ResolvedConfig, res: ServerResponse): Promise<void> {
  const bodyResult = await readJsonBody(req);
  if (!bodyResult.ok) {
    sendJson(res, 400, { error: bodyResult.message });
    return;
  }
  const result = applySealRead(bodyResult.body, config);
  if (!result.ok) {
    sendJson(res, 400, { error: result.message });
    return;
  }
  sendJson(res, 200, result.body);
}

// ---- The review queue route ------------------------------------------------

/** `GET /api/queue` — OC-08. Translates `buildQueueView`'s result into HTTP. */
function handleQueue(config: ResolvedConfig, res: ServerResponse): void {
  sendJson(res, 200, buildQueueView(config));
}

// ---- The corpus and ground-truth route -------------------------------------

/**
 * `GET /api/corpus` — OC-10. Translates `buildCorpusView`'s result into HTTP.
 * No `config` parameter: every path `buildCorpusView` reads is a
 * ground-truth-dir path, and `repoPaths.*` are getters that re-resolve
 * `$GROUND_TRUTH_DIR` on each access — a snapshot taken once at server
 * startup would go stale the moment `PUT /api/config` redirects it.
 *
 * Deliberately no server-side pre-refusal of `POST /api/run
 * {command:'generate:corpus'}` anywhere in this file: that command still
 * reaches `generateCorpus` and its own guard, unmediated, so a forced call
 * returns the real `ManifestNotSynthetic` message rather than this route's
 * paraphrase of it.
 */
function handleCorpus(res: ServerResponse): void {
  sendJson(res, 200, buildCorpusView());
}

// ---- The document list and detail routes -----------------------------------

/** `GET /api/documents` — OC-09. Translates `buildDocumentList`'s result into HTTP. */
function handleDocumentList(config: ResolvedConfig, res: ServerResponse): void {
  sendJson(res, 200, buildDocumentList(config));
}

/**
 * `GET /api/document/:docId` — OC-09 (routes around backlog item A1; the CLI issue
 * itself stays open). `rawDocId` is the path segment after `/api/document/`,
 * still percent-encoded — `buildDocumentView` decodes and validates it, so a
 * traversal attempt in any encoding 400s here rather than ever reaching a file read.
 */
function handleDocumentGet(config: ResolvedConfig, rawDocId: string, res: ServerResponse): void {
  const result = buildDocumentView(config, rawDocId);
  if (result.ok) {
    sendJson(res, 200, result.body);
    return;
  }
  if (result.status === 404) {
    sendJson(res, 404, { error: result.message, banner: result.banner });
    return;
  }
  sendJson(res, 400, { error: result.message });
}

// ---- The command runner route -------------------------------------------

const MAX_RUN_BODY_BYTES = 64 * 1024;

type JsonBodyResult =
  | { readonly ok: true; readonly body: unknown }
  | { readonly ok: false; readonly message: string };

async function readJsonBody(req: IncomingMessage): Promise<JsonBodyResult> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      const buf = chunk as Buffer;
      total += buf.length;
      if (total > MAX_RUN_BODY_BYTES) {
        return { ok: false, message: 'request body too large' };
      }
      chunks.push(buf);
    }
  } catch {
    return { ok: false, message: 'failed to read request body' };
  }
  if (chunks.length === 0) return { ok: true, body: {} };
  try {
    return { ok: true, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
  } catch {
    return { ok: false, message: 'request body must be valid JSON' };
  }
}

/** The one currently-streaming run, if any — what `DELETE /api/run` cancels. */
interface ActiveRunSlot {
  current: RunHandle | null;
}

function writeSseEvent(res: ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded) return;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  } catch {
    // The client is already gone — `res`'s own `close` handler (wired below)
    // is what cancels the child; a write racing that teardown is harmless.
  }
}

/**
 * Streams `stdout`/`stderr` as SSE events tagged by stream, then a terminal
 * `exit` event with the process's exit code (and whether it was cancelled).
 * A 409 short-circuits before any SSE header is written, so the run lock's
 * rejection reads as a normal JSON error, not a truncated stream.
 */
async function handleRunPost(
  req: IncomingMessage,
  res: ServerResponse,
  runLock: RunLock,
  activeRun: ActiveRunSlot,
): Promise<void> {
  const bodyResult = await readJsonBody(req);
  if (!bodyResult.ok) {
    sendJson(res, 400, { error: bodyResult.message });
    return;
  }

  const built = buildRunArgs(bodyResult.body);
  if (!built.ok) {
    sendJson(res, 400, { error: built.message });
    return;
  }

  const started = startCommand(built.command, built.args, runLock, {
    onLine: (stream, line) => writeSseEvent(res, stream, line),
    onExit: (result) => {
      activeRun.current = null;
      writeSseEvent(res, 'exit', result);
      if (!res.writableEnded) res.end();
    },
    onSpawnError: (message) => {
      activeRun.current = null;
      writeSseEvent(res, 'error', message);
      if (!res.writableEnded) res.end();
    },
  });

  if (!started.ok) {
    sendJson(res, 409, { error: `already running: ${started.running}`, running: started.running });
    return;
  }

  activeRun.current = started.handle;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  res.write(': connected\n\n');
  // Closing the tab (or any client disconnect) cancels the child — issue 04
  // acceptance criterion 2. `cancel()` is idempotent, so this firing again
  // after a normal `res.end()` above is harmless.
  res.on('close', () => activeRun.current?.cancel());
}

function handleRunDelete(res: ServerResponse, activeRun: ActiveRunSlot): void {
  if (activeRun.current === null) {
    sendJson(res, 404, { error: 'no run in progress' });
    return;
  }
  activeRun.current.cancel();
  sendJson(res, 200, { ok: true });
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  config: ResolvedConfig,
  runLock: RunLock,
  activeRun: ActiveRunSlot,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://console.internal');
  const method = req.method ?? 'GET';

  if (url.pathname === '/api/health') {
    if (method === 'GET') {
      handleHealth(config, res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname === '/api/config') {
    if (method === 'GET') {
      handleConfigGet(res);
      return;
    }
    if (method === 'PUT') {
      await handleConfigPut(req, res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname === '/api/backends') {
    if (method === 'GET') {
      await handleBackends(res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname === '/api/eval/latest') {
    if (method === 'GET') {
      handleEvalLatest(config, url, res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname === '/api/eval/sweep') {
    if (method === 'GET') {
      handleEvalSweep(config, url, res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname === '/api/evidence') {
    if (method === 'GET') {
      handleEvidence(config, url, res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname === '/api/seal') {
    if (method === 'GET') {
      handleSealStatus(res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname === '/api/seal/read') {
    if (method === 'POST') {
      await handleSealRead(req, config, res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname === '/api/queue') {
    if (method === 'GET') {
      handleQueue(config, res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname === '/api/corpus') {
    if (method === 'GET') {
      handleCorpus(res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname === '/api/documents') {
    if (method === 'GET') {
      handleDocumentList(config, res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname.startsWith('/api/document/')) {
    if (method === 'GET') {
      handleDocumentGet(config, url.pathname.slice('/api/document/'.length), res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname === '/api/run') {
    if (method === 'POST') {
      await handleRunPost(req, res, runLock, activeRun);
      return;
    }
    if (method === 'DELETE') {
      handleRunDelete(res, activeRun);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (url.pathname.startsWith('/api/')) {
    sendNotFound(res);
    return;
  }

  // The document detail page — OC-09. `/document` (the picker alone) and
  // `/document/<doc-id>` (picker plus detail) are both served the same static
  // shell; `document.js` reads the doc id, if any, off `location.pathname`
  // itself. Neither literal path exists under `PUBLIC_ROOT`, so without this
  // branch both would fall through to the generic static handler and 404 —
  // this is the one place a non-`/api/` GET is answered with a fixed file
  // rather than the path it was asked for.
  if (url.pathname === '/document' || url.pathname.startsWith('/document/')) {
    if (method === 'GET') {
      serveStatic('/document.html', res);
      return;
    }
    sendNotFound(res);
    return;
  }

  // The seal guard's own page — OC-05. Deliberately its own route rather than
  // a section of index.html: reaching a test-split number needs a navigation
  // away from the default view as one of its three deliberate actions
  // (acceptance criterion 1), not just a scroll.
  if (url.pathname === '/seal') {
    if (method === 'GET') {
      serveStatic('/seal.html', res);
      return;
    }
    sendNotFound(res);
    return;
  }

  if (method === 'GET') {
    serveStatic(url.pathname, res);
    return;
  }

  sendNotFound(res);
}

// ---- Server lifecycle ---------------------------------------------------

export interface ConsoleServer {
  readonly server: Server;
  readonly runLock: RunLock;
}

export function createConsoleServer(config: ResolvedConfig): ConsoleServer {
  const runLock = createRunLock();
  const activeRun: ActiveRunSlot = { current: null };
  const server = createServer((req, res) => {
    handleRequest(req, res, config, runLock, activeRun).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      if (!res.writableEnded) res.end('Internal Server Error');
    });
  });
  return { server, runLock };
}

export interface ConsoleHandle extends ConsoleServer {
  readonly url: string;
}

/**
 * Validate the host, bind, and resolve once listening — `server.address()`
 * is only meaningful after the `listening` event, which is what acceptance
 * criterion 2 asserts against.
 */
export async function startConsole(
  consoleConfig: ConsoleConfig,
  config: ResolvedConfig,
): Promise<ConsoleHandle> {
  assertLoopbackHost(consoleConfig.host);
  const { server, runLock } = createConsoleServer(config);

  await new Promise<void>((done, reject) => {
    server.once('error', reject);
    server.listen(consoleConfig.port, consoleConfig.host, () => done());
  });

  const address = server.address();
  const port = address !== null && typeof address === 'object' ? address.port : consoleConfig.port;
  return { server, runLock, url: `http://${consoleConfig.host}:${port}` };
}
