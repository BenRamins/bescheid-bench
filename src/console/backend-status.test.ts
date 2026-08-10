import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { clearAmbientPreflight } from '../../vitest.fixture-env.ts';
import { resolveConfig } from '../meta/config.ts';
import { envPath } from '../meta/env.ts';
import { buildBackendStatus, UNMEASURED_WARNING } from './backend-status.ts';
import { startConsole, type ConsoleHandle } from './server.ts';

/**
 * OC-03. `buildBackendStatus` is built entirely from `runDoctor({ write:
 * false })`, which is already covered by its own test file. These tests cover
 * only what this file adds: which of the three backends is effective, and the
 * exact `fellBack`/`reachable` shape reported for each — plus the one invariant
 * the issue names outright: probing never writes `.env`.
 *
 * **R0 changed how the endpoint is found, and these tests with it.** They used
 * to lean on `discoverLlamaCpp`'s `LLAMACPP_BASE_URL` override and its
 * `defaultPort`. Resolution now enumerates candidates and matches on the model
 * id, so every test here passes an explicit `candidates` list. That is not
 * merely a mechanical port: without it a test asserting `fellBack: true` would
 * pass on a laptop with nothing running and fail on the machine this run is on,
 * where two models are loaded — which is the exact class of hidden
 * host-dependence R0 exists to remove.
 *
 * `runDoctor` reads the real `.env`, so — exactly as before — these tests point
 * that file at a scratch value and restore it in `afterEach`.
 * `vitest.config.ts` sets `fileParallelism: false`, so this never races
 * `doctor.test.ts` doing the same thing in a different file.
 */

const originalEnv = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null;

/**
 * Same reason as `src/meta/doctor.test.ts`: these tests point `.env` at a
 * scratch value, and process-environment precedence means an operator's
 * `LLM_ADAPTER` — or the offline guard's — would otherwise decide what they
 * assert. See `clearAmbientPreflight`.
 */
const restoreAmbient = clearAmbientPreflight();
afterAll(restoreAmbient);

afterEach(() => {
  if (originalEnv === null) rmSync(envPath, { force: true });
  else writeFileSync(envPath, originalEnv, 'utf8');
});

const TEXT_MODEL = 'unsloth/Qwen3.6-35B-A3B-GGUF';

/** A dead port: nothing may listen on 1, so a probe against it always fails fast. */
const DEAD = 'http://127.0.0.1:1';

/** No candidate at all — the shape of a machine with no backend running. */
const NOTHING_RUNNING = { candidates: [], timeoutMs: 500 };

let open: Server | null = null;

afterEach(async () => {
  if (open !== null) await new Promise<void>((done) => open!.close(() => done()));
  open = null;
});

function writeEnv(fields: Record<string, string>): void {
  const body =
    Object.entries(fields)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n') + '\n';
  writeFileSync(envPath, body, 'utf8');
}

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  open = server;
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return `http://127.0.0.1:${port}`;
}

/** An OpenAI-shaped model listing plus llama.cpp's `/props`, as both real backends serve. */
async function stubBackend(modelId: string, contextTokens: number | null): Promise<string> {
  return listen((req, res) => {
    if (req.url === '/v1/models') {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ object: 'list', data: [{ id: modelId }] }));
      return;
    }
    if (req.url === '/props' && contextTokens !== null) {
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ default_generation_settings: { n_ctx: contextTokens } }));
      return;
    }
    res.writeHead(404).end();
  });
}

describe('buildBackendStatus — OCR', () => {
  it('reports the configured adapter, with no live/fallback concept — run 1 is local-only', async () => {
    writeEnv({ OCR_ADAPTER: 'local', LLM_ADAPTER: 'fixture' });
    const status = await buildBackendStatus(NOTHING_RUNNING);
    expect(status.ocr).toEqual({ adapter: 'local' });
  });
});

describe('buildBackendStatus — LLM: fixture', () => {
  it('is not a fallback when explicitly configured — mirrors selectFixtureAdapter', async () => {
    writeEnv({ LLM_ADAPTER: 'fixture' });
    const status = await buildBackendStatus(NOTHING_RUNNING);
    expect(status.llm).toEqual({ requested: 'fixture', fellBack: false, reachable: false });
    expect(status.warning).toBeNull();
  });
});

describe('buildBackendStatus — LLM: ollama', () => {
  it('reports fellBack when nothing serves the model — the line that must appear depends on this', async () => {
    writeEnv({ LLM_ADAPTER: 'ollama', EXTRACTION_MODEL: 'llama3.1:8b', LLM_BASE_URL: DEAD });
    const status = await buildBackendStatus({
      candidates: [{ baseUrl: DEAD, via: 'test' }],
      timeoutMs: 500,
    });
    expect(status.llm).toEqual({ requested: 'ollama', fellBack: true, reachable: false });
    // Issue 03 § The line that must appear — byte-identical, not paraphrased.
    expect(status.warning).toBe(UNMEASURED_WARNING);
    expect(status.warning).toContain('unmeasured');
  });

  it('reports reachable, with no fallback, when Ollama serves the configured model', async () => {
    const baseUrl = await stubBackend('llama3.1:8b', null);
    writeEnv({ LLM_ADAPTER: 'ollama', EXTRACTION_MODEL: 'llama3.1:8b' });
    const status = await buildBackendStatus({
      candidates: [{ baseUrl, via: 'test' }],
      timeoutMs: 1000,
    });
    expect(status.llm).toEqual({
      requested: 'ollama',
      fellBack: false,
      reachable: true,
      baseUrl,
      model: 'llama3.1:8b',
      discoveredVia: 'test',
      // Ollama does not serve llama.cpp's `/props`; a null is the honest answer.
      contextTokens: null,
    });
    expect(status.warning).toBeNull();
  });

  it('falls back to ollama for an unrecognised LLM_ADAPTER value, matching src/llm/select.ts', async () => {
    writeEnv({ LLM_ADAPTER: 'totally-unknown-xyz', EXTRACTION_MODEL: 'llama3.1:8b' });
    const status = await buildBackendStatus(NOTHING_RUNNING);
    expect(status.llm.requested).toBe('ollama');
    expect(status.llm.fellBack).toBe(true);
    expect(status.warning).toBe(UNMEASURED_WARNING);
  });
});

describe('buildBackendStatus — LLM: llamacpp', () => {
  it('names the model, base URL, how it was found and the context window — acceptance criterion 1', async () => {
    const baseUrl = await stubBackend(TEXT_MODEL, 4096);
    writeEnv({ LLM_ADAPTER: 'llamacpp', EXTRACTION_MODEL: TEXT_MODEL });

    const status = await buildBackendStatus({
      candidates: [{ baseUrl, via: 'test candidate' }],
      timeoutMs: 1000,
    });

    expect(status.llm).toEqual({
      requested: 'llamacpp',
      fellBack: false,
      reachable: true,
      baseUrl,
      model: TEXT_MODEL,
      discoveredVia: 'test candidate',
      contextTokens: 4096,
    });
    expect(status.warning).toBeNull();
    // The issue's own curl example greps the live JSON for this key.
    expect(JSON.stringify(status)).toContain('contextTokens');
  });

  it('shows fellBack with nothing else to show when nothing answers — acceptance criterion 2', async () => {
    writeEnv({ LLM_ADAPTER: 'llamacpp', EXTRACTION_MODEL: TEXT_MODEL });

    const status = await buildBackendStatus({
      candidates: [{ baseUrl: DEAD, via: 'test' }],
      timeoutMs: 500,
    });

    expect(status.llm).toEqual({ requested: 'llamacpp', fellBack: true, reachable: false });
    // The issue's own curl example greps the live JSON for this word.
    expect(JSON.stringify(status)).toContain('unmeasured');
  });

  it('binds to the endpoint carrying its own model when two are up — the R0 failure, at the console', async () => {
    const vision = await stubBackend('Keyven/german-ocr-3.1', 4096);
    const text = await listen((req, res) => {
      if (req.url === '/v1/models') {
        res
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ object: 'list', data: [{ id: TEXT_MODEL }] }));
        return;
      }
      res.writeHead(404).end();
    });
    writeEnv({ LLM_ADAPTER: 'llamacpp', EXTRACTION_MODEL: TEXT_MODEL });

    const status = await buildBackendStatus({
      // Vision first, exactly as newest-first log discovery would have ordered it.
      candidates: [
        { baseUrl: vision, via: 'newest launch' },
        { baseUrl: text, via: 'older launch' },
      ],
      timeoutMs: 1000,
    });

    expect(status.llm.baseUrl).toBe(text);
    expect(status.llm.model).toBe(TEXT_MODEL);
  });
});

describe('probing never mutates .env — acceptance criterion 4', () => {
  it('leaves .env byte-identical after ten probes', async () => {
    writeEnv({ LLM_ADAPTER: 'fixture', EXTRACTION_MODEL: TEXT_MODEL });
    const before = readFileSync(envPath, 'utf8');

    for (let i = 0; i < 10; i++) await buildBackendStatus(NOTHING_RUNNING);

    expect(readFileSync(envPath, 'utf8')).toBe(before);
  });

  it('creates no .env at all when none exists yet — write:false really means false', async () => {
    rmSync(envPath, { force: true });
    await buildBackendStatus(NOTHING_RUNNING);
    expect(existsSync(envPath)).toBe(false);
  });
});

describe('GET /api/backends — HTTP wiring', () => {
  it('200s with the ocr/llm shape', async () => {
    const handle: ConsoleHandle = await startConsole(
      { host: '127.0.0.1', port: 0 },
      resolveConfig(),
    );
    try {
      const response = await fetch(`${handle.url}/api/backends`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');

      const body = (await response.json()) as {
        ocr: { adapter: string };
        llm: { requested: string; fellBack: boolean; reachable: boolean };
        warning: string | null;
      };
      expect(typeof body.ocr.adapter).toBe('string');
      expect(typeof body.llm.requested).toBe('string');
      expect(typeof body.llm.fellBack).toBe('boolean');
      expect(typeof body.llm.reachable).toBe('boolean');
      if (body.llm.fellBack) expect(body.warning).toEqual(expect.any(String));
      else expect(body.warning).toBeNull();
    } finally {
      handle.server.closeAllConnections();
      await new Promise<void>((done) => handle.server.close(() => done()));
    }
  });
});
