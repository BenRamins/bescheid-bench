import { describe, expect, it } from 'vitest';
import {
  assertEndpointServes,
  BackendAmbiguous,
  BackendAuthRejected,
  BackendNotFound,
  candidateEndpoints,
  enumerateBackends,
  inspectBackends,
  ModelUnspecified,
  probeEndpoint,
  resolveBackend,
  resolveRole,
  serves,
  WrongModelLoaded,
  type ModelListing,
} from './resolve.ts';

/**
 * R0 — binding by model id rather than by port.
 *
 * Every endpoint here is stubbed. The suite must never depend on which models
 * this particular machine happens to have loaded, and the failure this story
 * fixes is only reproducible with *two* backends up, which is not a state a test
 * can ask a host to be in.
 */

const TEXT_MODEL = 'unsloth/Qwen3.6-35B-A3B-GGUF';
const VISION_MODEL = 'Keyven/german-ocr-3.1';

interface StubEndpoint {
  /** `null` models the Studio behaviour of listing everything it knows. */
  models: ModelListing[];
  status?: number;
}

/**
 * A `fetch` that answers `/v1/models` from a map of base URL to listing.
 *
 * Records the Authorization header it saw, because "does the probe actually send
 * the key" is not observable from the resolution result and is exactly the thing
 * that was wrong before this story.
 */
function stubFetch(endpoints: Record<string, StubEndpoint>): {
  fetchImpl: typeof fetch;
  authSeen: (baseUrl: string) => string | null;
  calls: () => string[];
} {
  const auth = new Map<string, string | null>();
  const calls: string[] = [];

  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    const origin = `${url.protocol}//${url.host}`;
    calls.push(url.toString());
    const headers = new Headers(init?.headers ?? {});
    auth.set(origin, headers.get('authorization'));

    const endpoint = endpoints[origin];
    if (endpoint === undefined) throw new Error(`connect ECONNREFUSED ${url.host}`);
    const status = endpoint.status ?? 200;
    return new Response(JSON.stringify({ object: 'list', data: endpoint.models }), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  return {
    fetchImpl,
    authSeen: (baseUrl) => auth.get(baseUrl) ?? null,
    calls: () => calls,
  };
}

const at = (baseUrl: string) => ({ baseUrl, via: 'test' });

/**
 * The rejection, typed.
 *
 * Catching inline widens to `Value | Error`, which TypeScript cannot narrow, and
 * every assertion below is on the error rather than on a value that will never
 * arrive. Throwing when the promise *resolves* matters as much as the typing: a
 * resolution here means resolution silently picked an endpoint, which is the
 * whole failure R0.T2 forbids.
 */
async function rejection<T>(promise: Promise<unknown>): Promise<T> {
  return promise.then(
    () => {
      throw new Error('expected a rejection, got a value');
    },
    (error: unknown) => error as T,
  );
}

describe('probeEndpoint', () => {
  it('reads the model ids an endpoint reports', async () => {
    const { fetchImpl } = stubFetch({
      'http://127.0.0.1:1': { models: [{ id: TEXT_MODEL, loaded: null }] },
    });
    const probe = await probeEndpoint(at('http://127.0.0.1:1'), { fetchImpl });
    expect(probe.status).toBe('ok');
    expect(probe.models.map((m) => m.id)).toEqual([TEXT_MODEL]);
  });

  it('reports an unreachable endpoint as a value, never an exception', async () => {
    const { fetchImpl } = stubFetch({});
    const probe = await probeEndpoint(at('http://127.0.0.1:9'), { fetchImpl });
    expect(probe.status).toBe('unreachable');
    expect(probe.models).toEqual([]);
  });

  it('keeps a 401 distinct from unreachable — a rejected key is not an absent backend', async () => {
    const { fetchImpl } = stubFetch({ 'http://127.0.0.1:1': { models: [], status: 401 } });
    const probe = await probeEndpoint(at('http://127.0.0.1:1'), { fetchImpl });
    expect(probe.status).toBe('auth_rejected');
    expect(probe.status).not.toBe('unreachable');
  });

  it('sends the key as a bearer header when one is configured', async () => {
    const { fetchImpl, authSeen } = stubFetch({
      'http://127.0.0.1:1': { models: [{ id: TEXT_MODEL, loaded: null }] },
    });
    await probeEndpoint(at('http://127.0.0.1:1'), { fetchImpl, apiKey: 'sk-fake' });
    expect(authSeen('http://127.0.0.1:1')).toBe('Bearer sk-fake');
  });

  it('sends no Authorization header when no key is configured', async () => {
    const { fetchImpl, authSeen } = stubFetch({
      'http://127.0.0.1:1': { models: [{ id: TEXT_MODEL, loaded: null }] },
    });
    await probeEndpoint(at('http://127.0.0.1:1'), { fetchImpl });
    expect(authSeen('http://127.0.0.1:1')).toBeNull();
  });
});

describe('serves', () => {
  it('treats a listing with no loaded flag as served — llama-server lists only what it holds', () => {
    const probe = {
      baseUrl: 'x',
      via: 't',
      status: 'ok' as const,
      models: [{ id: TEXT_MODEL, loaded: null }],
    };
    expect(serves(probe, TEXT_MODEL)).toBe(true);
  });

  it('refuses a model the endpoint lists but says it is not serving — Studio lists everything', () => {
    const probe = {
      baseUrl: 'x',
      via: 't',
      status: 'ok' as const,
      models: [
        { id: TEXT_MODEL, loaded: true },
        { id: VISION_MODEL, loaded: false },
      ],
    };
    expect(serves(probe, TEXT_MODEL)).toBe(true);
    expect(serves(probe, VISION_MODEL)).toBe(false);
  });
});

describe('resolveBackend — R0.T1: each adapter binds to the endpoint carrying its own model', () => {
  const twoBackends = {
    'http://127.0.0.1:1': { models: [{ id: TEXT_MODEL, loaded: null }] },
    'http://127.0.0.1:2': { models: [{ id: VISION_MODEL, loaded: null }] },
  };

  it('binds the extraction model to the endpoint reporting it', async () => {
    const { fetchImpl } = stubFetch(twoBackends);
    const bound = await resolveBackend(TEXT_MODEL, {
      fetchImpl,
      candidates: [at('http://127.0.0.1:1'), at('http://127.0.0.1:2')],
    });
    expect(bound.baseUrl).toBe('http://127.0.0.1:1');
    expect(bound.modelId).toBe(TEXT_MODEL);
  });

  it('binds the vision model to the *other* endpoint, from the identical candidate list', async () => {
    const { fetchImpl } = stubFetch(twoBackends);
    const bound = await resolveBackend(VISION_MODEL, {
      fetchImpl,
      candidates: [at('http://127.0.0.1:1'), at('http://127.0.0.1:2')],
    });
    expect(bound.baseUrl).toBe('http://127.0.0.1:2');
    expect(bound.modelId).toBe(VISION_MODEL);
  });

  it('binds by the loaded flag when both endpoints list both models — the Studio shape', async () => {
    const { fetchImpl } = stubFetch({
      'http://127.0.0.1:1': {
        models: [
          { id: TEXT_MODEL, loaded: true },
          { id: VISION_MODEL, loaded: false },
        ],
      },
      'http://127.0.0.1:2': {
        models: [
          { id: TEXT_MODEL, loaded: false },
          { id: VISION_MODEL, loaded: true },
        ],
      },
    });
    const candidates = [at('http://127.0.0.1:1'), at('http://127.0.0.1:2')];
    await expect(resolveBackend(TEXT_MODEL, { fetchImpl, candidates })).resolves.toMatchObject({
      baseUrl: 'http://127.0.0.1:1',
    });
    await expect(resolveBackend(VISION_MODEL, { fetchImpl, candidates })).resolves.toMatchObject({
      baseUrl: 'http://127.0.0.1:2',
    });
  });
});

describe('resolveBackend — R0.T2: fail loudly, never guess', () => {
  it('raises BackendNotFound naming every endpoint probed and every id found', async () => {
    const { fetchImpl } = stubFetch({
      'http://127.0.0.1:1': { models: [{ id: VISION_MODEL, loaded: null }] },
    });
    const attempt = resolveBackend(TEXT_MODEL, {
      fetchImpl,
      candidates: [at('http://127.0.0.1:1'), at('http://127.0.0.1:9')],
    });
    await expect(attempt).rejects.toBeInstanceOf(BackendNotFound);
    const error = await rejection<BackendNotFound>(attempt);
    expect(error.message).toContain('http://127.0.0.1:1');
    expect(error.message).toContain('http://127.0.0.1:9');
    expect(error.message).toContain(VISION_MODEL);
  });

  it('raises BackendAmbiguous rather than picking when one id is at two endpoints', async () => {
    const { fetchImpl } = stubFetch({
      'http://127.0.0.1:1': { models: [{ id: TEXT_MODEL, loaded: null }] },
      'http://127.0.0.1:2': { models: [{ id: TEXT_MODEL, loaded: null }] },
    });
    const attempt = resolveBackend(TEXT_MODEL, {
      fetchImpl,
      candidates: [at('http://127.0.0.1:1'), at('http://127.0.0.1:2')],
    });
    await expect(attempt).rejects.toBeInstanceOf(BackendAmbiguous);
    const error = await rejection<BackendAmbiguous>(attempt);
    expect(error.endpoints).toEqual(['http://127.0.0.1:1', 'http://127.0.0.1:2']);
  });

  it('neither case falls through to a default endpoint', async () => {
    const { fetchImpl, calls } = stubFetch({});
    await expect(
      resolveBackend(TEXT_MODEL, { fetchImpl, candidates: [at('http://127.0.0.1:9')] }),
    ).rejects.toBeInstanceOf(BackendNotFound);
    // Only the candidate given. No 8888, no 11434, no 8080 tried behind our back.
    expect(calls()).toEqual(['http://127.0.0.1:9/v1/models']);
  });

  it('raises BackendAuthRejected when the only endpoint answers 401', async () => {
    const { fetchImpl } = stubFetch({ 'http://127.0.0.1:1': { models: [], status: 401 } });
    await expect(
      resolveBackend(TEXT_MODEL, { fetchImpl, candidates: [at('http://127.0.0.1:1')] }),
    ).rejects.toBeInstanceOf(BackendAuthRejected);
  });

  it("names the missing key when there is none, and the rejected one when there is", async () => {
    const { fetchImpl } = stubFetch({ 'http://127.0.0.1:1': { models: [], status: 401 } });
    const candidates = [at('http://127.0.0.1:1')];
    const noKey = await rejection<Error>(resolveBackend(TEXT_MODEL, { fetchImpl, candidates }));
    expect(noKey.message).toContain('No API key is configured');
    const badKey = await rejection<Error>(
      resolveBackend(TEXT_MODEL, { fetchImpl, candidates, apiKey: 'sk-bad' }),
    );
    expect(badKey.message).toContain('not accepted');
  });
});

describe('resolveBackend — R0.T6: the binding survives the port moving', () => {
  it('resolves the same model id after the endpoint changes address', async () => {
    const before = stubFetch({
      'http://127.0.0.1:14016': { models: [{ id: TEXT_MODEL, loaded: null }] },
    });
    const first = await resolveBackend(TEXT_MODEL, {
      fetchImpl: before.fetchImpl,
      candidates: [at('http://127.0.0.1:14016'), at('http://127.0.0.1:58903')],
    });
    expect(first.baseUrl).toBe('http://127.0.0.1:14016');

    // Same model, restarted onto a different port. Nothing about the request changes.
    const after = stubFetch({
      'http://127.0.0.1:58903': { models: [{ id: TEXT_MODEL, loaded: null }] },
    });
    const second = await resolveBackend(TEXT_MODEL, {
      fetchImpl: after.fetchImpl,
      candidates: [at('http://127.0.0.1:14016'), at('http://127.0.0.1:58903')],
    });
    expect(second.modelId).toBe(first.modelId);
    expect(second.baseUrl).toBe('http://127.0.0.1:58903');
  });

  it('falls through to the search when a pinned base URL has gone stale', async () => {
    const { fetchImpl } = stubFetch({
      'http://127.0.0.1:58903': { models: [{ id: TEXT_MODEL, loaded: null }] },
    });
    const bound = await resolveBackend(TEXT_MODEL, {
      fetchImpl,
      preferredBaseUrl: 'http://127.0.0.1:14016',
      candidates: undefined,
      defaultPorts: [58903],
      logDir: 'does-not-exist',
    });
    expect(bound.baseUrl).toBe('http://127.0.0.1:58903');
  });

  it('a pinned base URL that still serves the model ends the search', async () => {
    const { fetchImpl, calls } = stubFetch({
      'http://127.0.0.1:14016': { models: [{ id: TEXT_MODEL, loaded: null }] },
      'http://127.0.0.1:58903': { models: [{ id: TEXT_MODEL, loaded: null }] },
    });
    const bound = await resolveBackend(TEXT_MODEL, {
      fetchImpl,
      preferredBaseUrl: 'http://127.0.0.1:14016',
      defaultPorts: [58903],
      logDir: 'does-not-exist',
    });
    expect(bound.baseUrl).toBe('http://127.0.0.1:14016');
    // The duplicate at 58903 is never even probed — so it cannot make this ambiguous.
    expect(calls()).toEqual(['http://127.0.0.1:14016/v1/models']);
  });
});

describe('candidateEndpoints', () => {
  it('folds a pinned URL in front of the discovered ones rather than replacing them', () => {
    const candidates = candidateEndpoints({
      preferredBaseUrl: 'http://127.0.0.1:14016',
      logDir: 'does-not-exist',
      defaultPorts: [8888, 11434],
    });
    expect(candidates[0]!.baseUrl).toBe('http://127.0.0.1:14016');
    expect(candidates.map((c) => c.baseUrl)).toContain('http://127.0.0.1:8888');
    expect(candidates.map((c) => c.baseUrl)).toContain('http://127.0.0.1:11434');
  });

  it("carries another role's pinned URL so a half-configured pair still resolves", () => {
    const candidates = candidateEndpoints({
      otherBaseUrls: ['http://127.0.0.1:8890'],
      logDir: 'does-not-exist',
      defaultPorts: [],
    });
    expect(candidates.map((c) => c.baseUrl)).toEqual(['http://127.0.0.1:8890']);
  });

  it('never lists the same base URL twice', () => {
    const candidates = candidateEndpoints({
      preferredBaseUrl: 'http://127.0.0.1:8888',
      otherBaseUrls: ['http://127.0.0.1:8888'],
      logDir: 'does-not-exist',
      defaultPorts: [8888],
    });
    expect(candidates).toHaveLength(1);
  });
});

describe('resolveRole — an unset model id asks the machine, and only while the answer is unique', () => {
  it('binds the single loaded model when the id is unset', async () => {
    const { fetchImpl } = stubFetch({
      'http://127.0.0.1:1': { models: [{ id: TEXT_MODEL, loaded: null }] },
    });
    const bound = await resolveRole('extraction', 'EXTRACTION_MODEL', '', {
      fetchImpl,
      candidates: [at('http://127.0.0.1:1')],
    });
    expect(bound.modelId).toBe(TEXT_MODEL);
  });

  it('raises ModelUnspecified when two models are loaded and nothing says which', async () => {
    const { fetchImpl } = stubFetch({
      'http://127.0.0.1:1': { models: [{ id: TEXT_MODEL, loaded: null }] },
      'http://127.0.0.1:2': { models: [{ id: VISION_MODEL, loaded: null }] },
    });
    const attempt = resolveRole('extraction', 'EXTRACTION_MODEL', '', {
      fetchImpl,
      candidates: [at('http://127.0.0.1:1'), at('http://127.0.0.1:2')],
    });
    await expect(attempt).rejects.toBeInstanceOf(ModelUnspecified);
    const error = await rejection<ModelUnspecified>(attempt);
    expect(error.found).toHaveLength(2);
    expect(error.message).toContain('EXTRACTION_MODEL');
  });

  it('distinguishes "nothing is running" from "which one" by what it found', async () => {
    const { fetchImpl } = stubFetch({});
    const error = await rejection<ModelUnspecified>(
      resolveRole('extraction', 'EXTRACTION_MODEL', '', {
        fetchImpl,
        candidates: [at('http://127.0.0.1:9')],
      }),
    );
    expect(error).toBeInstanceOf(ModelUnspecified);
    expect(error.found).toEqual([]);
  });
});

describe('assertEndpointServes — R0.T9: guard every call by model class', () => {
  it('passes when the endpoint serves the model the payload is for', async () => {
    const { fetchImpl } = stubFetch({
      'http://127.0.0.1:2': { models: [{ id: VISION_MODEL, loaded: null }] },
    });
    await expect(
      assertEndpointServes('http://127.0.0.1:2', VISION_MODEL, { fetchImpl }),
    ).resolves.toBeUndefined();
  });

  it('raises WrongModelLoaded naming both ids when an image would go to a text model', async () => {
    const { fetchImpl } = stubFetch({
      'http://127.0.0.1:1': { models: [{ id: TEXT_MODEL, loaded: true }] },
    });
    const attempt = assertEndpointServes('http://127.0.0.1:1', VISION_MODEL, { fetchImpl });
    await expect(attempt).rejects.toBeInstanceOf(WrongModelLoaded);
    const error = await rejection<WrongModelLoaded>(attempt);
    expect(error.expected).toBe(VISION_MODEL);
    expect(error.actual).toBe(TEXT_MODEL);
    expect(error.message).toContain(VISION_MODEL);
    expect(error.message).toContain(TEXT_MODEL);
  });
});

describe('inspectBackends — R0.T4: what `doctor` prints', () => {
  it('reports every endpoint probed and which role bound to which', async () => {
    const { fetchImpl } = stubFetch({
      'http://127.0.0.1:1': { models: [{ id: TEXT_MODEL, loaded: null }] },
      'http://127.0.0.1:2': { models: [{ id: VISION_MODEL, loaded: null }] },
    });
    const inspection = await inspectBackends(
      [
        {
          role: 'extraction',
          setting: 'EXTRACTION_MODEL',
          modelId: TEXT_MODEL,
          baseUrl: '',
          apiKey: '',
        },
        {
          role: 'ocr-vlm',
          setting: 'OCR_VLM_MODEL',
          modelId: VISION_MODEL,
          baseUrl: '',
          apiKey: '',
        },
      ],
      { fetchImpl, candidates: [at('http://127.0.0.1:1'), at('http://127.0.0.1:2')] },
    );

    expect(inspection.probes.map((p) => p.baseUrl).sort()).toEqual([
      'http://127.0.0.1:1',
      'http://127.0.0.1:2',
    ]);
    expect(inspection.bindings).toEqual([
      expect.objectContaining({ role: 'extraction', baseUrl: 'http://127.0.0.1:1', error: null }),
      expect.objectContaining({ role: 'ocr-vlm', baseUrl: 'http://127.0.0.1:2', error: null }),
    ]);
  });

  it('reports a role that could not bind as a named error rather than raising', async () => {
    const { fetchImpl } = stubFetch({
      'http://127.0.0.1:1': { models: [{ id: TEXT_MODEL, loaded: null }] },
    });
    const inspection = await inspectBackends(
      [
        {
          role: 'extraction',
          setting: 'EXTRACTION_MODEL',
          modelId: TEXT_MODEL,
          baseUrl: '',
          apiKey: '',
        },
        {
          role: 'ocr-vlm',
          setting: 'OCR_VLM_MODEL',
          modelId: VISION_MODEL,
          baseUrl: '',
          apiKey: '',
        },
      ],
      { fetchImpl, candidates: [at('http://127.0.0.1:1')] },
    );
    expect(inspection.bindings[0]!.error).toBeNull();
    expect(inspection.bindings[1]!.error).toContain('BackendNotFound');
    expect(inspection.bindings[1]!.baseUrl).toBeNull();
  });
});

describe('enumerateBackends', () => {
  it('probes every candidate and keeps the unreachable ones in the report', async () => {
    const { fetchImpl } = stubFetch({
      'http://127.0.0.1:1': { models: [{ id: TEXT_MODEL, loaded: null }] },
    });
    const probes = await enumerateBackends({
      fetchImpl,
      candidates: [at('http://127.0.0.1:1'), at('http://127.0.0.1:9')],
    });
    expect(probes.map((p) => p.status)).toEqual(['ok', 'unreachable']);
  });
});
