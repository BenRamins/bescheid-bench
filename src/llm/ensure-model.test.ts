import { describe, expect, it, vi } from 'vitest';
import { ensureModel } from './ensure-model.ts';
import { WrongModelLoaded, type ModelListing } from './resolve.ts';

/**
 * R0.T8 — the model swap as a capability.
 *
 * Everything is injected. A test that shelled out to `unsloth run` would load a
 * 35B model onto whoever ran the suite, and a test that waited on the real poll
 * interval would take thirty minutes to report a failure.
 */

const TEXT_MODEL = 'unsloth/Qwen3.6-35B-A3B-GGUF';
const VISION_MODEL = 'Keyven/german-ocr-3.1';

/**
 * A `fetch` over a *mutable* endpoint map, so a test can model the one thing
 * that makes this story hard: the port moving while we are looking away.
 */
function stubFetch(endpoints: Map<string, ModelListing[]>): typeof fetch {
  return (async (input: unknown) => {
    const url = new URL(String(input));
    const origin = `${url.protocol}//${url.host}`;
    const models = endpoints.get(origin);
    if (models === undefined) throw new Error(`connect ECONNREFUSED ${url.host}`);
    return new Response(JSON.stringify({ object: 'list', data: models }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

const at = (baseUrl: string) => ({ baseUrl, via: 'test' });
const noWait = { sleep: async () => undefined, pollIntervalMs: 1, pollTimeoutMs: 5 };

describe('ensureModel', () => {
  it('returns immediately when the model is already loaded, and never touches the CLI', async () => {
    const endpoints = new Map([['http://127.0.0.1:1', [{ id: TEXT_MODEL, loaded: null }]]]);
    const runCli = vi.fn(async () => true);

    const result = await ensureModel(TEXT_MODEL, {
      fetchImpl: stubFetch(endpoints),
      candidates: [at('http://127.0.0.1:1')],
      runCli,
      ...noWait,
    });

    expect(result.outcome).toBe('already-loaded');
    expect(result.backend?.baseUrl).toBe('http://127.0.0.1:1');
    expect(runCli).not.toHaveBeenCalled();
  });

  it('swaps, then re-resolves from scratch because the port moved', async () => {
    const endpoints = new Map([['http://127.0.0.1:1', [{ id: TEXT_MODEL, loaded: null }]]]);
    // `unsloth run` adds a server on a *different* port. Nothing patches the old
    // base URL — the whole point is that resolution is redone.
    const runCli = vi.fn(async () => {
      endpoints.set('http://127.0.0.1:2', [{ id: VISION_MODEL, loaded: null }]);
      return true;
    });

    const result = await ensureModel(VISION_MODEL, {
      fetchImpl: stubFetch(endpoints),
      candidates: [at('http://127.0.0.1:1'), at('http://127.0.0.1:2')],
      runCli,
      ...noWait,
    });

    expect(runCli).toHaveBeenCalledWith(VISION_MODEL);
    expect(result.outcome).toBe('swapped');
    expect(result.backend?.baseUrl).toBe('http://127.0.0.1:2');
  });

  it('raises WrongModelLoaded rather than proceeding when the endpoint serves something else', async () => {
    const endpoints = new Map<string, ModelListing[]>([
      ['http://127.0.0.1:1', [{ id: TEXT_MODEL, loaded: null }]],
    ]);
    // The CLI reports success, and the endpoint that appears claims to hold the
    // model we asked for — but says it is *serving* the other one.
    const runCli = vi.fn(async () => {
      endpoints.set('http://127.0.0.1:2', [
        { id: VISION_MODEL, loaded: null },
        { id: TEXT_MODEL, loaded: true },
      ]);
      return true;
    });

    await expect(
      ensureModel(VISION_MODEL, {
        fetchImpl: stubFetch(endpoints),
        candidates: [at('http://127.0.0.1:2')],
        runCli,
        ...noWait,
      }),
    ).rejects.toBeInstanceOf(WrongModelLoaded);
  });

  it('falls back to a printed instruction and polling when the CLI is absent', async () => {
    const endpoints = new Map<string, ModelListing[]>();
    const announced: string[] = [];
    let polls = 0;

    const result = await ensureModel(VISION_MODEL, {
      fetchImpl: stubFetch(endpoints),
      candidates: [at('http://127.0.0.1:2')],
      runCli: async () => false,
      announce: (message) => announced.push(message),
      sleep: async () => {
        // The human loads it in the Studio UI while we wait.
        if (++polls === 1) endpoints.set('http://127.0.0.1:2', [{ id: VISION_MODEL, loaded: null }]);
      },
      pollIntervalMs: 1,
      pollTimeoutMs: 10,
    });

    expect(announced).toHaveLength(1);
    expect(announced[0]).toContain(`unsloth run ${VISION_MODEL}`);
    expect(result.outcome).toBe('loaded-by-hand');
    expect(result.backend?.baseUrl).toBe('http://127.0.0.1:2');
  });

  it('gives up with a named reason rather than halting, so the run continues without it', async () => {
    const result = await ensureModel(VISION_MODEL, {
      fetchImpl: stubFetch(new Map()),
      candidates: [at('http://127.0.0.1:2')],
      runCli: async () => false,
      announce: () => undefined,
      ...noWait,
    });

    expect(result.outcome).toBe('unavailable');
    expect(result.backend).toBeNull();
    expect(result.detail).toContain(VISION_MODEL);
  });

  it('treats an unconfigured model id as nothing to ensure', async () => {
    const result = await ensureModel('', { runCli: async () => true, ...noWait });
    expect(result.outcome).toBe('unavailable');
    expect(result.detail).toContain('no model id was configured');
  });
});
