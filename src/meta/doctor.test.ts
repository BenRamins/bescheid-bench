import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { clearAmbientPreflight } from '../../vitest.fixture-env.ts';
import { runDoctor } from './doctor.ts';
import { PREFLIGHT_KEYS, PREFLIGHT_OPTIONAL, envPath, parseDotenv, readEnvFile } from './env.ts';
import { readFileSync } from 'node:fs';

const originalEnv = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null;

/**
 * Every test here writes a scratch `.env` and asserts what resolves from it, so
 * the operator's own preflight variables have to be out of the way — production
 * precedence is process environment over file, and under `LLM_ADAPTER=fixture`
 * the ambient value beat the file these tests had just written. See
 * `clearAmbientPreflight`.
 */
const restoreAmbient = clearAmbientPreflight();
afterAll(restoreAmbient);

afterEach(() => {
  if (originalEnv === null) rmSync(envPath, { force: true });
  else writeFileSync(envPath, originalEnv, 'utf8');
});

/**
 * Nothing here may probe this machine's real ports. `runDoctor` enumerates every
 * local backend since R0, and on the host this run is on that finds two live
 * models — so a test left to the real candidate list would assert one thing on a
 * developer laptop and another on the machine the numbers come from.
 */
const NO_BACKENDS = { resolve: { candidates: [], timeoutMs: 500 } };

describe('pnpm doctor', () => {
  it('self-heals every missing preflight field and creates $DATA_DIR', async () => {
    rmSync(envPath, { force: true });

    const report = await runDoctor(NO_BACKENDS);

    // Every key *except* the ones whose default is empty. R0 added six of those
    // — two model ids, two base URLs and two keys — and "healed" means "a
    // default was written", which is not what happens to a field whose honest
    // resolved state is absent. `LLM_API_KEY` in particular must never be
    // reported as healed: inventing a value for it is the one thing this repo
    // may not do.
    const expected = PREFLIGHT_KEYS.filter((key) => !PREFLIGHT_OPTIONAL.has(key));
    expect(report.healed.sort()).toEqual([...expected].sort());
    expect(existsSync(envPath)).toBe(true);
    expect(existsSync(report.data_dir)).toBe(true);

    const written = readEnvFile();
    for (const key of expected) expect(written[key]).toBeTruthy();
  });

  it('reports the backend actually in the path, and no vestigial Ollama field — R1.T4', async () => {
    writeFileSync(envPath, 'LLM_ADAPTER=llamacpp\n', 'utf8');
    const report = await runDoctor(NO_BACKENDS);
    expect(report).toHaveProperty('ocr_adapter');
    expect(report).toHaveProperty('llm_adapter');
    expect(report).toHaveProperty('llm_backend');
    expect(report.llm_backend).toBe('llamacpp');
    expect(typeof report.llm_reachable).toBe('boolean');
    // The field that read as a failure on every run while Ollama was never in
    // the path at all.
    expect(Object.keys(report)).not.toContain('ollama_reachable');
    expect(report.ocr_adapter).toBe('local');
  });

  it('prints every endpoint probed and which adapter bound to it — R0.T4', async () => {
    writeFileSync(
      envPath,
      'LLM_ADAPTER=llamacpp\nEXTRACTION_MODEL=text/model\nOCR_VLM_MODEL=vision/model\n',
      'utf8',
    );

    const report = await runDoctor({
      resolve: {
        timeoutMs: 500,
        candidates: [
          { baseUrl: 'http://127.0.0.1:7001', via: 'stub' },
          { baseUrl: 'http://127.0.0.1:7002', via: 'stub' },
        ],
        fetchImpl: (async (input: unknown) => {
          const url = new URL(String(input));
          const id = url.port === '7001' ? 'text/model' : 'vision/model';
          return new Response(JSON.stringify({ object: 'list', data: [{ id }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }) as unknown as typeof fetch,
      },
    });

    expect(report).toHaveProperty('backends');
    expect(report.backends.map((b) => b.base_url).sort()).toEqual([
      'http://127.0.0.1:7001',
      'http://127.0.0.1:7002',
    ]);
    // Two model ids, two distinct bindings — the whole point of R0.
    const bindings = Object.fromEntries(
      report.backends.filter((b) => b.bound_by.length > 0).map((b) => [b.base_url, b.bound_by]),
    );
    expect(bindings).toEqual({
      'http://127.0.0.1:7001': ['extraction'],
      'http://127.0.0.1:7002': ['ocr-vlm'],
    });
    expect(report.roles.map((r) => r.error)).toEqual([null, null]);
  });

  it('reports a missing key as absent rather than inventing one', async () => {
    writeFileSync(envPath, 'LLM_ADAPTER=llamacpp\n', 'utf8');
    const report = await runDoctor(NO_BACKENDS);
    expect(report.llm_api_key_present).toBe(false);
    expect(JSON.stringify(report)).not.toContain('sk-');
  });

  it('leaves an already-populated .env untouched', async () => {
    const body = PREFLIGHT_KEYS.map((k) => `${k}=custom-${k}`).join('\n') + '\n';
    writeFileSync(envPath, body, 'utf8');

    const report = await runDoctor(NO_BACKENDS);

    expect(report.healed).toEqual([]);
    expect(parseDotenv(readFileSync(envPath, 'utf8')).OCR_ADAPTER).toBe('custom-OCR_ADAPTER');
  });

  it('treats an unreachable backend as a normal outcome rather than an error', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'doctor-'));
    try {
      writeFileSync(envPath, 'LLM_BASE_URL=http://127.0.0.1:1\nEXTRACTION_MODEL=text/model\n', 'utf8');
      const report = await runDoctor({
        resolve: { candidates: [{ baseUrl: 'http://127.0.0.1:1', via: 'stub' }], timeoutMs: 500 },
      });
      expect(report.llm_reachable).toBe(false);
      // Named, not swallowed: the operator gets to see *why* nothing bound.
      expect(report.roles.find((r) => r.role === 'extraction')?.error).toContain('BackendNotFound');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('still reports ollama_reachable when Ollama really is the backend', async () => {
    writeFileSync(envPath, 'LLM_ADAPTER=ollama\nLLM_BASE_URL=http://127.0.0.1:1\n', 'utf8');
    const report = await runDoctor(NO_BACKENDS);
    expect(report.ollama_reachable).toBe(false);
  });
});
