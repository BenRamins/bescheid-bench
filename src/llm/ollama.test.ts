import { createServer, type Server } from 'node:http';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OllamaAdapter, REPAIR_INSTRUCTION } from './ollama.ts';
import { FixtureAdapter } from './fixture.ts';
import { LlmUnavailable } from './types.ts';
import { RecordingAdapter, resetLlmSelection, selectLlmAdapter } from './select.ts';
import { resolveConfig } from '../meta/config.ts';

/**
 * A loopback stand-in for Ollama, so the repair retry and the failure paths are
 * exercised on every machine, whether or not a model is installed.
 */
async function stubOllama(replies: string[]): Promise<{ origin: string; server: Server; seen: string[] }> {
  const seen: string[] = [];
  let call = 0;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      if (request.url === '/api/tags') {
        response.writeHead(200, { 'content-type': 'application/json' }).end('{"models":[]}');
        return;
      }
      // R0 binds by model id, and Ollama serves the OpenAI-shaped listing that
      // makes that possible alongside its own native API.
      if (request.url === '/v1/models') {
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ object: 'list', data: [{ id: 'llama3.1:8b' }] }));
        return;
      }
      seen.push(body);
      const reply = replies[Math.min(call++, replies.length - 1)] ?? '';
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ response: reply }));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  return {
    origin: `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`,
    server,
    seen,
  };
}

const SCHEMA = { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] };
let open: Server | null = null;

afterEach(async () => {
  if (open !== null) await new Promise<void>((done) => open!.close(() => done()));
  open = null;
  resetLlmSelection();
});

describe('OllamaAdapter', () => {
  it('sends the schema as the constrained-decoding format', async () => {
    const stub = await stubOllama(['{"ok":true}']);
    open = stub.server;

    const completion = await new OllamaAdapter({ baseUrl: stub.origin, model: 'llama3.1:8b' }).complete(
      'prompt',
      SCHEMA,
    );

    expect(completion.value).toEqual({ ok: true });
    expect(completion.mode).toBe('ollama');
    expect(completion.repaired).toBe(false);
    expect(JSON.parse(stub.seen[0]!).format).toEqual(SCHEMA);
    expect(JSON.parse(stub.seen[0]!).stream).toBe(false);
  });

  it('strips a code fence a local model wrapped its answer in', async () => {
    const stub = await stubOllama(['```json\n{"ok":true}\n```']);
    open = stub.server;
    const completion = await new OllamaAdapter({ baseUrl: stub.origin, model: 'm' }).complete('p', SCHEMA);
    expect(completion.value).toEqual({ ok: true });
    expect(completion.repaired).toBe(false);
  });

  it('retries exactly once with a repair instruction', async () => {
    const stub = await stubOllama(['not json at all', '{"ok":true}']);
    open = stub.server;

    const completion = await new OllamaAdapter({ baseUrl: stub.origin, model: 'm' }).complete('p', SCHEMA);

    expect(completion.value).toEqual({ ok: true });
    expect(completion.repaired).toBe(true);
    expect(stub.seen).toHaveLength(2);
    expect(JSON.parse(stub.seen[1]!).prompt).toContain(REPAIR_INSTRUCTION);
    expect(JSON.parse(stub.seen[1]!).prompt).toContain('not json at all');
  });

  it('gives up after the single retry and hands the raw answer to the caller', async () => {
    const stub = await stubOllama(['nope', 'still nope']);
    open = stub.server;

    const completion = await new OllamaAdapter({ baseUrl: stub.origin, model: 'm' }).complete('p', SCHEMA);

    expect(stub.seen).toHaveLength(2);
    expect(completion.repaired).toBe(true);
    // The extractor owns the SchemaViolation, so every adapter rejects the same way.
    expect(completion.value).toBe('still nope');
  });

  it('raises LlmUnavailable when nothing is listening', async () => {
    const adapter = new OllamaAdapter({ baseUrl: 'http://127.0.0.1:1', model: 'm', timeoutMs: 500 });
    await expect(adapter.complete('p', SCHEMA)).rejects.toThrow(LlmUnavailable);
  });
});

describe('adapter selection', () => {
  it('honours LLM_ADAPTER=fixture without probing anything', async () => {
    const selection = await selectLlmAdapter({ ...resolveConfig(), llmAdapter: 'fixture' });
    expect(selection.adapter.name).toBe('fixture');
    expect(selection.fellBack).toBe(false);
  });

  it('falls back to fixtures when nothing serves the extraction model, and says so', async () => {
    const selection = await selectLlmAdapter(
      { ...resolveConfig(), llmAdapter: 'ollama', extractionModel: 'llama3.1:8b' },
      { candidates: [{ baseUrl: 'http://127.0.0.1:1', via: 'test' }], timeoutMs: 500 },
    );
    expect(selection.adapter.name).toBe('fixture');
    expect(selection.fellBack).toBe(true);
    expect(selection.reachable).toBe(false);
    // Reported, never silent: the note names the failure that caused the swap.
    expect(selection.note).toContain('BackendNotFound');
  });

  it('uses Ollama when it serves the configured model id', async () => {
    const stub = await stubOllama(['{"ok":true}']);
    open = stub.server;
    const selection = await selectLlmAdapter(
      { ...resolveConfig(), llmAdapter: 'ollama', extractionModel: 'llama3.1:8b' },
      { candidates: [{ baseUrl: stub.origin, via: 'test' }], timeoutMs: 1000 },
    );
    expect(selection.adapter.name).toBe('ollama');
    expect(selection.fellBack).toBe(false);
    expect(selection.reachable).toBe(true);
    expect(selection.endpoint).toBe(stub.origin);
    expect(selection.model).toBe('llama3.1:8b');
  });

  // AMT-45: an unregistered LLM_ADAPTER name (not just a typo of "ollama")
  // must still fall back rather than crash an unattended run.
  it('treats an unrecognised LLM_ADAPTER name as ollama', async () => {
    const selection = await selectLlmAdapter(
      { ...resolveConfig(), llmAdapter: 'azure', extractionModel: 'llama3.1:8b' },
      { candidates: [{ baseUrl: 'http://127.0.0.1:1', via: 'test' }], timeoutMs: 500 },
    );
    expect(selection.requested).toBe('ollama');
    expect(selection.adapter.name).toBe('fixture');
    expect(selection.fellBack).toBe(true);
  });

  // R0: the two failures that look alike from a distance and must not be
  // treated alike. Nothing running is ordinary; something running that the
  // configuration cannot name is a one-line fix being papered over.
  it('raises rather than falling back when one model id is served by two endpoints', async () => {
    const first = await stubOllama(['{"ok":true}']);
    const second = await stubOllama(['{"ok":true}']);
    open = first.server;
    try {
      await expect(
        selectLlmAdapter(
          { ...resolveConfig(), llmAdapter: 'ollama', extractionModel: 'llama3.1:8b' },
          {
            candidates: [
              { baseUrl: first.origin, via: 'test' },
              { baseUrl: second.origin, via: 'test' },
            ],
            timeoutMs: 1000,
          },
        ),
      ).rejects.toThrow(/served by 2 endpoints/);
    } finally {
      await new Promise<void>((done) => second.server.close(() => done()));
    }
  });

  it('raises rather than falling back when the model id is unset and two are loaded', async () => {
    // Two endpoints, two different models, and nothing saying which one this run
    // is for. Run 1 could answer "whichever is loaded"; that answer is gone.
    const listings: Record<string, string> = {
      'http://127.0.0.1:7001': 'llama3.1:8b',
      'http://127.0.0.1:7002': 'Keyven/german-ocr-3.1',
    };
    const fetchImpl = (async (input: unknown) => {
      const url = new URL(String(input));
      const id = listings[`${url.protocol}//${url.host}`];
      if (id === undefined) throw new Error('ECONNREFUSED');
      return new Response(JSON.stringify({ object: 'list', data: [{ id }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    await expect(
      selectLlmAdapter(
        { ...resolveConfig(), llmAdapter: 'ollama', extractionModel: '' },
        {
          fetchImpl,
          candidates: [
            { baseUrl: 'http://127.0.0.1:7001', via: 'test' },
            { baseUrl: 'http://127.0.0.1:7002', via: 'test' },
          ],
        },
      ),
    ).rejects.toThrow(/EXTRACTION_MODEL/);
  });
});

describe('fixture recording', () => {
  it('records a fixture for every live answer, so the suite can replay it offline', async () => {
    const stub = await stubOllama(['{"ok":true}']);
    open = stub.server;
    const dir = mkdtempSync(join(tmpdir(), 'recording-'));

    const inner = new OllamaAdapter({ baseUrl: stub.origin, model: 'llama3.1:8b' });
    const recording = new RecordingAdapter(inner, dir);
    await recording.complete('a prompt worth replaying', SCHEMA);

    const replayed = await new FixtureAdapter(dir).complete('a prompt worth replaying', SCHEMA);
    expect(replayed.mode).toBe('fixture:recorded');
    expect(replayed.value).toEqual({ ok: true });
    expect(replayed.model).toBe('llama3.1:8b');

    rmSync(dir, { recursive: true, force: true });
  });

  it('does not record a malformed answer as if it were a good one', async () => {
    const stub = await stubOllama(['nope', 'still nope']);
    open = stub.server;
    const dir = mkdtempSync(join(tmpdir(), 'recording-'));

    await new RecordingAdapter(new OllamaAdapter({ baseUrl: stub.origin, model: 'm' }), dir).complete(
      'p',
      SCHEMA,
    );

    expect(readdirSync(dir)).toHaveLength(0);
    rmSync(dir, { recursive: true, force: true });
  });
});
