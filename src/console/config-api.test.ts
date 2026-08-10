import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveConfig } from '../meta/config.ts';
import {
  PREFLIGHT_DEFAULTS,
  PREFLIGHT_KEYS,
  envPath,
  readEnvFile,
  repoRoot,
  resolvePreflight,
  serialiseDotenv,
} from '../meta/env.ts';
import { applyConfigUpdate, buildConfigView } from './config-api.ts';
import { startConsole, type ConsoleHandle } from './server.ts';

/**
 * OC-02. `buildConfigView` is pure (`resolvePreflightDetailed` projected
 * through it, same as `resolveConfig`) and gets its own fileValues/processEnv
 * maps for every test — no real file touched. `applyConfigUpdate` has no
 * such injection seam: like `runDoctor` (`doctor.test.ts`), it always reads
 * and writes the real `.env`, so every test that reaches its write path
 * follows the same snapshot-and-restore convention `doctor.test.ts` and
 * `backend-status.test.ts` already use. `vitest.config.ts`'s
 * `fileParallelism: false` keeps this from racing those files.
 */

const originalEnv = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null;

afterEach(() => {
  if (originalEnv === null) rmSync(envPath, { force: true });
  else writeFileSync(envPath, originalEnv, 'utf8');
});

async function closeHandle(handle: ConsoleHandle): Promise<void> {
  handle.server.closeAllConnections();
  await new Promise<void>((done) => handle.server.close(() => done()));
}

describe('buildConfigView', () => {
  it('labels every preflight field with the built-in default when nothing else supplies a value', () => {
    const view = buildConfigView({}, {});
    expect(view.fields).toEqual(
      PREFLIGHT_KEYS.map((key) => ({ key, value: PREFLIGHT_DEFAULTS[key], source: 'built-in default' })),
    );
  });

  it('prefers the .env file over the default', () => {
    const view = buildConfigView({ LLM_ADAPTER: 'fixture' }, {});
    expect(view.fields.find((f) => f.key === 'LLM_ADAPTER')).toEqual({
      key: 'LLM_ADAPTER',
      value: 'fixture',
      source: '.env',
    });
  });

  it('prefers the process environment over both — the issue\'s own curl example asserts the default branch exists', () => {
    const view = buildConfigView({ GATE_THRESHOLD: '0.5' }, { GATE_THRESHOLD: '0.99' });
    expect(view.fields.find((f) => f.key === 'GATE_THRESHOLD')).toEqual({
      key: 'GATE_THRESHOLD',
      value: '0.99',
      source: 'process env',
    });
  });

  it('shows LLAMACPP_BASE_URL read-only and unset when the process does not carry it, never reading it from .env', () => {
    const view = buildConfigView({ LLAMACPP_BASE_URL: 'http://from-dotenv-should-be-ignored' }, {});
    expect(view.llamacppBaseUrl).toEqual({
      value: '',
      set: false,
      readOnly: true,
      note: expect.any(String),
    });
  });

  it('reflects LLAMACPP_BASE_URL from the process environment when set', () => {
    const view = buildConfigView({}, { LLAMACPP_BASE_URL: 'http://127.0.0.1:8080' });
    expect(view.llamacppBaseUrl).toEqual({
      value: 'http://127.0.0.1:8080',
      set: true,
      readOnly: true,
      note: expect.any(String),
    });
  });

  it('orders fields the same way serialiseDotenv writes them', () => {
    const view = buildConfigView({}, {});
    expect(view.fields.map((f) => f.key)).toEqual(PREFLIGHT_KEYS);
  });
});

describe('applyConfigUpdate — validation refuses before any write', () => {
  it.each(['abc', '1.5', '-0.1', '', '  ', 'NaN', 'Infinity', '2'])(
    'refuses GATE_THRESHOLD=%j, echoing the offending value',
    (raw) => {
      const before = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null;
      const result = applyConfigUpdate({ GATE_THRESHOLD: raw });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(400);
        expect(result.message).toContain('GATE_THRESHOLD');
        expect(result.message).toContain(JSON.stringify(raw));
      }
      expect(existsSync(envPath) ? readFileSync(envPath, 'utf8') : null).toBe(before);
    },
  );

  it.each(['0', '1', '0.85', '0.5', '0.0', '1.0'])('accepts GATE_THRESHOLD=%j', (raw) => {
    const result = applyConfigUpdate({ GATE_THRESHOLD: raw });
    expect(result.ok).toBe(true);
  });

  it.each(['0', '-1', '4.5', 'abc', '', '  ', '65', '99', 'NaN', 'Infinity'])(
    'refuses PIPELINE_CONCURRENCY=%j, echoing the offending value',
    (raw) => {
      const before = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null;
      const result = applyConfigUpdate({ PIPELINE_CONCURRENCY: raw });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(400);
        expect(result.message).toContain('PIPELINE_CONCURRENCY');
        expect(result.message).toContain(JSON.stringify(raw));
      }
      expect(existsSync(envPath) ? readFileSync(envPath, 'utf8') : null).toBe(before);
    },
  );

  it.each(['1', '4', '64'])('accepts PIPELINE_CONCURRENCY=%j', (raw) => {
    const result = applyConfigUpdate({ PIPELINE_CONCURRENCY: raw });
    expect(result.ok).toBe(true);
  });

  it.each(['..', '/', '.'])(
    'refuses DATA_DIR=%j and writes nothing — acceptance criterion 2',
    (raw) => {
      const before = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null;
      const result = applyConfigUpdate({ DATA_DIR: raw });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(400);
        expect(result.message).toContain('DATA_DIR');
      }
      expect(existsSync(envPath) ? readFileSync(envPath, 'utf8') : null).toBe(before);
    },
  );

  it('refuses a DATA_DIR escaping the repo root entirely', () => {
    const result = applyConfigUpdate({ DATA_DIR: '../outside-the-repo' });
    expect(result.ok).toBe(false);
  });

  it('accepts a DATA_DIR strictly inside the repo root', () => {
    const result = applyConfigUpdate({ DATA_DIR: './scratch-data-dir' });
    expect(result.ok).toBe(true);
  });

  it('refuses GROUND_TRUTH_DIR escaping the repo root — same containment shape as DATA_DIR', () => {
    const result = applyConfigUpdate({ GROUND_TRUTH_DIR: '..' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('GROUND_TRUTH_DIR');
  });

  it('allows GROUND_TRUTH_DIR=. — its own documented default (R4), unlike DATA_DIR', () => {
    const result = applyConfigUpdate({ GROUND_TRUTH_DIR: '.' });
    expect(result.ok).toBe(true);
  });

  it('allows a GROUND_TRUTH_DIR that contains golden/ — that is its job, unlike DATA_DIR', () => {
    // repoRoot itself contains golden/ — the checkout guard that refuses this
    // for DATA_DIR must not apply to GROUND_TRUTH_DIR.
    const result = applyConfigUpdate({ GROUND_TRUTH_DIR: repoRoot });
    expect(result.ok).toBe(true);
  });

  it('passes OCR_ADAPTER and LLM_ADAPTER through unvalidated — src/llm/select.ts and src/ocr/analyze.ts own the registry (AMT-45)', () => {
    expect(applyConfigUpdate({ OCR_ADAPTER: 'azure' }).ok).toBe(true);
    expect(applyConfigUpdate({ LLM_ADAPTER: 'anything-at-all' }).ok).toBe(true);
  });

  it('refuses an unknown field, writing nothing', () => {
    const before = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null;
    const result = applyConfigUpdate({ NOT_A_REAL_FIELD: 'x' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('NOT_A_REAL_FIELD');
    expect(existsSync(envPath) ? readFileSync(envPath, 'utf8') : null).toBe(before);
  });

  it('refuses LLAMACPP_BASE_URL — read-only, not a preflight key', () => {
    const result = applyConfigUpdate({ LLAMACPP_BASE_URL: 'http://evil.example' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain('LLAMACPP_BASE_URL');
  });

  it('refuses a non-string field value', () => {
    expect(applyConfigUpdate({ GATE_THRESHOLD: 0.5 }).ok).toBe(false);
    expect(applyConfigUpdate({ OCR_ADAPTER: null }).ok).toBe(false);
    expect(applyConfigUpdate({ OCR_ADAPTER: ['local'] }).ok).toBe(false);
  });

  it('refuses a non-object body rather than throwing', () => {
    expect(applyConfigUpdate('nope').ok).toBe(false);
    expect(applyConfigUpdate(null).ok).toBe(false);
    expect(applyConfigUpdate(undefined).ok).toBe(false);
    expect(applyConfigUpdate(['DATA_DIR']).ok).toBe(false);
    expect(applyConfigUpdate(42).ok).toBe(false);
  });
});

describe('applyConfigUpdate — writes through serialiseDotenv, never hand-formatted', () => {
  it('is byte-identical to what pnpm doctor would produce for the same values — acceptance criterion 4', () => {
    rmSync(envPath, { force: true });
    const result = applyConfigUpdate({ GATE_THRESHOLD: '0.42' });
    expect(result.ok).toBe(true);

    const expected = serialiseDotenv(resolvePreflight({ GATE_THRESHOLD: '0.42' }, {}));
    expect(readFileSync(envPath, 'utf8')).toBe(expected);
  });

  it('leaves every untouched key\'s line byte-identical — a partial PUT is an edit, not a rewrite (acceptance criterion 3)', () => {
    writeFileSync(
      envPath,
      serialiseDotenv(
        resolvePreflight(
          {
            OCR_ADAPTER: 'custom-ocr',
            EXTRACTION_MODEL: 'custom-model',
            DATA_DIR: './scratch-data-dir',
          },
          {},
        ),
      ),
      'utf8',
    );
    const before = readEnvFile();

    const result = applyConfigUpdate({ GATE_THRESHOLD: '0.42' });
    expect(result.ok).toBe(true);

    const after = readEnvFile();
    expect(after.GATE_THRESHOLD).toBe('0.42');
    for (const key of PREFLIGHT_KEYS) {
      if (key === 'GATE_THRESHOLD') continue;
      expect(after[key]).toBe(before[key]);
    }
  });

  it('never lets a process-env value leak into the written file', () => {
    rmSync(envPath, { force: true });
    const original = process.env.OCR_ADAPTER;
    process.env.OCR_ADAPTER = 'from-process-env';
    try {
      const result = applyConfigUpdate({ GATE_THRESHOLD: '0.6' });
      expect(result.ok).toBe(true);
      expect(readEnvFile().OCR_ADAPTER).toBe(PREFLIGHT_DEFAULTS.OCR_ADAPTER);
    } finally {
      if (original === undefined) delete process.env.OCR_ADAPTER;
      else process.env.OCR_ADAPTER = original;
    }
  });

  it('is what pnpm doctor prints next — acceptance criterion 1', () => {
    rmSync(envPath, { force: true });
    applyConfigUpdate({ GATE_THRESHOLD: '0.33' });
    expect(resolveConfig().gateThreshold).toBeCloseTo(0.33);
  });

  it('returns the fresh post-write view in the response body', () => {
    rmSync(envPath, { force: true });
    const result = applyConfigUpdate({ GATE_THRESHOLD: '0.7' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.body.fields.find((f) => f.key === 'GATE_THRESHOLD')).toEqual({
        key: 'GATE_THRESHOLD',
        value: '0.7',
        source: '.env',
      });
    }
  });

  it('never masks a value — nothing in this repo is a secret (acceptance criterion 5)', () => {
    rmSync(envPath, { force: true });
    const result = applyConfigUpdate({ EXTRACTION_MODEL: 'unsloth/Qwen3.6-35B-A3B-GGUF' });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.body.fields.find((f) => f.key === 'EXTRACTION_MODEL')?.value).toBe('unsloth/Qwen3.6-35B-A3B-GGUF');
    }
  });
});

describe('HTTP wiring — GET/PUT /api/config', () => {
  it('GET 200s with a built-in-default field — the issue\'s own curl example', async () => {
    rmSync(envPath, { force: true });
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const response = await fetch(`${handle.url}/api/config`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      const text = await response.text();
      expect(text).toContain('"source":"built-in default"');
    } finally {
      await closeHandle(handle);
    }
  });

  it('PUT DATA_DIR=".." 400s and writes nothing — the issue\'s own curl example', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const before = existsSync(envPath) ? readFileSync(envPath, 'utf8') : null;
      const response = await fetch(`${handle.url}/api/config`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ DATA_DIR: '..' }),
      });
      expect(response.status).toBe(400);
      expect(existsSync(envPath) ? readFileSync(envPath, 'utf8') : null).toBe(before);
    } finally {
      await closeHandle(handle);
    }
  });

  it('a successful PUT is immediately visible to the next GET', async () => {
    rmSync(envPath, { force: true });
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const put = await fetch(`${handle.url}/api/config`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ GATE_THRESHOLD: '0.6' }),
      });
      expect(put.status).toBe(200);

      const get = await fetch(`${handle.url}/api/config`);
      const body = (await get.json()) as { fields: Array<{ key: string; value: string; source: string }> };
      expect(body.fields.find((f) => f.key === 'GATE_THRESHOLD')).toEqual({
        key: 'GATE_THRESHOLD',
        value: '0.6',
        source: '.env',
      });
    } finally {
      await closeHandle(handle);
    }
  });

  it('a partial PUT over HTTP leaves a previously-set field intact', async () => {
    writeFileSync(envPath, serialiseDotenv(resolvePreflight({ OCR_ADAPTER: 'custom-ocr' }, {})), 'utf8');
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const put = await fetch(`${handle.url}/api/config`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ GATE_THRESHOLD: '0.55' }),
      });
      expect(put.status).toBe(200);
      expect(readEnvFile().OCR_ADAPTER).toBe('custom-ocr');
    } finally {
      await closeHandle(handle);
    }
  });

  it('400s malformed JSON rather than crashing the server', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const response = await fetch(`${handle.url}/api/config`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: '{not json',
      });
      expect(response.status).toBe(400);

      const health = await fetch(`${handle.url}/api/health`);
      expect(health.status).toBe(200);
    } finally {
      await closeHandle(handle);
    }
  });

  it('404s an unsupported method on /api/config', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const response = await fetch(`${handle.url}/api/config`, { method: 'DELETE' });
      expect(response.status).toBe(404);
    } finally {
      await closeHandle(handle);
    }
  });
});
