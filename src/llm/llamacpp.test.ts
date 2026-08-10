import { createServer, type Server } from 'node:http';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LlamaCppAdapter } from './llamacpp.ts';
import { FixtureAdapter } from './fixture.ts';
import { REPAIR_INSTRUCTION } from './ollama.ts';
import { LLM_TIMEOUT_MS, LlmUnavailable } from './types.ts';
import { RecordingAdapter, resetLlmSelection, selectLlmAdapter } from './select.ts';
import { resolveConfig } from '../meta/config.ts';

/**
 * A loopback stand-in for `llama-server`, so the dialect this adapter speaks is
 * pinned on every machine — including the ones with no 22 GB GGUF on disk.
 */
async function stubLlamaCpp(
  replies: string[],
  options: { status?: number; body?: string; modelId?: string } = {},
): Promise<{ origin: string; server: Server; seen: string[] }> {
  const seen: string[] = [];
  let call = 0;
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => (body += chunk));
    request.on('end', () => {
      if (request.url === '/v1/models') {
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ object: 'list', data: [{ id: options.modelId ?? 'stub/model' }] }));
        return;
      }
      seen.push(body);
      if (options.status !== undefined) {
        response.writeHead(options.status).end(options.body ?? '');
        return;
      }
      const reply = replies[Math.min(call++, replies.length - 1)] ?? '';
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: reply } }] }));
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
const savedBaseUrl = process.env.LLAMACPP_BASE_URL;

afterEach(async () => {
  if (open !== null) await new Promise<void>((done) => open!.close(() => done()));
  open = null;
  if (savedBaseUrl === undefined) delete process.env.LLAMACPP_BASE_URL;
  else process.env.LLAMACPP_BASE_URL = savedBaseUrl;
  resetLlmSelection();
});

describe('LlamaCppAdapter', () => {
  it('sends the schema as response_format, which is what constrains decoding', async () => {
    const stub = await stubLlamaCpp(['{"ok":true}']);
    open = stub.server;

    const completion = await new LlamaCppAdapter({
      baseUrl: stub.origin,
      model: 'stub/model',
    }).complete('prompt', SCHEMA);

    expect(completion.value).toEqual({ ok: true });
    expect(completion.mode).toBe('llamacpp');
    expect(completion.model).toBe('stub/model');
    expect(completion.repaired).toBe(false);

    const sent = JSON.parse(stub.seen[0]!);
    expect(sent.response_format.type).toBe('json_schema');
    expect(sent.response_format.json_schema.schema).toEqual(SCHEMA);
    expect(sent.response_format.json_schema.strict).toBe(true);
    expect(sent.stream).toBe(false);
    expect(sent.temperature).toBe(0);
    expect(sent.messages).toEqual([{ role: 'user', content: 'prompt' }]);
  });

  it('strips a code fence a local model wrapped its answer in', async () => {
    const stub = await stubLlamaCpp(['```json\n{"ok":true}\n```']);
    open = stub.server;
    const completion = await new LlamaCppAdapter({ baseUrl: stub.origin, model: 'm' }).complete(
      'p',
      SCHEMA,
    );
    expect(completion.value).toEqual({ ok: true });
    expect(completion.repaired).toBe(false);
  });

  it('retries exactly once, handing the model back its own bad answer', async () => {
    const stub = await stubLlamaCpp(['not json at all', '{"ok":true}']);
    open = stub.server;

    const completion = await new LlamaCppAdapter({ baseUrl: stub.origin, model: 'm' }).complete(
      'p',
      SCHEMA,
    );

    expect(completion.value).toEqual({ ok: true });
    expect(completion.repaired).toBe(true);
    expect(stub.seen).toHaveLength(2);
    expect(JSON.parse(stub.seen[1]!).messages).toEqual([
      { role: 'user', content: 'p' },
      { role: 'assistant', content: 'not json at all' },
      { role: 'user', content: REPAIR_INSTRUCTION },
    ]);
  });

  it('gives up after the single retry and hands the raw answer to the caller', async () => {
    const stub = await stubLlamaCpp(['nope', 'still nope']);
    open = stub.server;

    const completion = await new LlamaCppAdapter({ baseUrl: stub.origin, model: 'm' }).complete(
      'p',
      SCHEMA,
    );

    expect(stub.seen).toHaveLength(2);
    expect(completion.repaired).toBe(true);
    // The extractor owns the SchemaViolation, so every adapter rejects the same way.
    expect(completion.value).toBe('still nope');
  });

  it('raises LlmUnavailable when nothing is listening', async () => {
    const adapter = new LlamaCppAdapter({ baseUrl: 'http://127.0.0.1:1', model: 'm', timeoutMs: 500 });
    await expect(adapter.complete('p', SCHEMA)).rejects.toThrow(LlmUnavailable);
  });

  it('waits LLM_TIMEOUT_MS by default, and honours an explicit ceiling — A3.1', async () => {
    // Pinned because the default is a *measurement* parameter, not a comfort
    // setting: at 120 seconds it turned seven slow documents into seven recall
    // misses and put a number about this machine's `llama-server` on a page
    // about whether the pipeline declines correctly. `AbortSignal.timeout` is
    // where the value actually lands, so that is what is observed.
    const stub = await stubLlamaCpp(['{"ok":true}']);
    open = stub.server;
    const spy = vi.spyOn(AbortSignal, 'timeout');

    await new LlamaCppAdapter({ baseUrl: stub.origin, model: 'm' }).complete('p', SCHEMA);
    expect(spy).toHaveBeenLastCalledWith(LLM_TIMEOUT_MS);
    expect(LLM_TIMEOUT_MS).toBe(600_000);

    await new LlamaCppAdapter({ baseUrl: stub.origin, model: 'm', timeoutMs: 1234 }).complete(
      'p',
      SCHEMA,
    );
    expect(spy).toHaveBeenLastCalledWith(1234);
    spy.mockRestore();
  });

  it('puts the server’s own words in the error, not just the status code', async () => {
    // The realistic 400 here is a prompt longer than the server's context slot,
    // and "HTTP 400" alone sends the reader looking for a network fault.
    const stub = await stubLlamaCpp([], {
      status: 400,
      body: '{"error":{"message":"the request exceeds the available context size"}}',
    });
    open = stub.server;

    await expect(
      new LlamaCppAdapter({ baseUrl: stub.origin, model: 'm' }).complete('p', SCHEMA),
    ).rejects.toThrow(/exceeds the available context size/);
  });

  it('treats a body with no choices as an empty answer rather than crashing', async () => {
    const stub = await stubLlamaCpp(['']);
    open = stub.server;
    const completion = await new LlamaCppAdapter({ baseUrl: stub.origin, model: 'm' }).complete(
      'p',
      SCHEMA,
    );
    expect(completion.repaired).toBe(true);
    expect(completion.value).toBe('');
  });
});

describe('selecting llamacpp', () => {
  it('uses llama-server when one serves the configured model, and says where it found it', async () => {
    const stub = await stubLlamaCpp(['{"ok":true}']);
    open = stub.server;

    const selection = await selectLlmAdapter(
      { ...resolveConfig(), llmAdapter: 'llamacpp', extractionModel: 'stub/model' },
      { candidates: [{ baseUrl: stub.origin, via: 'test candidate' }], timeoutMs: 1000 },
    );

    expect(selection.adapter.name).toBe('llamacpp');
    expect(selection.fellBack).toBe(false);
    expect(selection.reachable).toBe(true);
    expect(selection.note).toContain('stub/model');
    expect(selection.note).toContain(stub.origin);
  });

  it('falls back to fixtures when no llama-server is up, and says so', async () => {
    const selection = await selectLlmAdapter(
      { ...resolveConfig(), llmAdapter: 'llamacpp', extractionModel: 'stub/model' },
      { candidates: [{ baseUrl: 'http://127.0.0.1:1', via: 'test' }], timeoutMs: 500 },
    );

    expect(selection.adapter.name).toBe('fixture');
    expect(selection.requested).toBe('llamacpp');
    expect(selection.fellBack).toBe(true);
    expect(selection.reachable).toBe(false);
  });

  // R0: the failure this run exists to prevent, at the adapter boundary. A
  // vision model started after the text model is the *newest* launch, so
  // discovery's newest-first order would have handed it to the extractor.
  it('binds past a newer endpoint holding the wrong model', async () => {
    const text = await stubLlamaCpp(['{"ok":true}'], { modelId: 'stub/text-model' });
    const vision = await stubLlamaCpp(['{"ok":true}'], { modelId: 'stub/vision-model' });
    open = text.server;
    try {
      const selection = await selectLlmAdapter(
        { ...resolveConfig(), llmAdapter: 'llamacpp', extractionModel: 'stub/text-model' },
        {
          candidates: [
            { baseUrl: vision.origin, via: 'newest launch' },
            { baseUrl: text.origin, via: 'older launch' },
          ],
          timeoutMs: 1000,
        },
      );
      expect(selection.endpoint).toBe(text.origin);
      expect(selection.model).toBe('stub/text-model');
    } finally {
      await new Promise<void>((done) => vision.server.close(() => done()));
    }
  });

  it('records a fixture for every live answer, so the suite can replay it offline', async () => {
    const stub = await stubLlamaCpp(['{"ok":true}']);
    open = stub.server;
    const dir = mkdtempSync(join(tmpdir(), 'recording-llamacpp-'));

    const inner = new LlamaCppAdapter({ baseUrl: stub.origin, model: 'stub/model' });
    await new RecordingAdapter(inner, dir).complete('a prompt worth replaying', SCHEMA);

    const replayed = await new FixtureAdapter(dir).complete('a prompt worth replaying', SCHEMA);
    expect(replayed.mode).toBe('fixture:recorded');
    expect(replayed.value).toEqual({ ok: true });
    expect(replayed.model).toBe('stub/model');
    expect(readdirSync(dir)).toHaveLength(1);

    rmSync(dir, { recursive: true, force: true });
  });
});
