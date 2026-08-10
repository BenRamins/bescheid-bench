import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { repoRoot } from '../meta/env.ts';
import {
  DEFAULT_CONSOLE_HOST,
  DEFAULT_CONSOLE_PORT,
  NonLoopbackHostError,
  PUBLIC_ROOT,
  assertLoopbackHost,
  createRunLock,
  resolveConsoleConfig,
  resolvePublicPath,
  startConsole,
  type ConsoleHandle,
} from './server.ts';

/**
 * OC-01 acceptance criteria 2, 3 and 5, plus the run lock's 409 semantics.
 * Criterion 1 (prints one URL line and stays up) and 6 (Ctrl-C exits
 * cleanly) are process-level and covered by the issue's own Verification
 * block against `pnpm console`, not here.
 */

describe('resolveConsoleConfig', () => {
  it('defaults to 4174 / 127.0.0.1', () => {
    expect(resolveConsoleConfig({ positionals: [], flags: {} }, {})).toEqual({
      port: DEFAULT_CONSOLE_PORT,
      host: DEFAULT_CONSOLE_HOST,
    });
  });

  it('reads CONSOLE_PORT and CONSOLE_HOST from the environment', () => {
    const config = resolveConsoleConfig(
      { positionals: [], flags: {} },
      { CONSOLE_PORT: '5000', CONSOLE_HOST: '0.0.0.0' },
    );
    expect(config).toEqual({ port: 5000, host: '0.0.0.0' });
  });

  it('lets --port and --host override the environment', () => {
    const config = resolveConsoleConfig(
      { positionals: [], flags: { port: '6000', host: 'evil.example' } },
      { CONSOLE_PORT: '5000', CONSOLE_HOST: '0.0.0.0' },
    );
    expect(config).toEqual({ port: 6000, host: 'evil.example' });
  });

  it('falls back to the default port on a non-numeric CONSOLE_PORT', () => {
    const config = resolveConsoleConfig({ positionals: [], flags: {} }, { CONSOLE_PORT: 'nope' });
    expect(config.port).toBe(DEFAULT_CONSOLE_PORT);
  });
});

describe('assertLoopbackHost', () => {
  it('accepts the literal loopback address', () => {
    expect(() => assertLoopbackHost('127.0.0.1')).not.toThrow();
  });

  it.each(['0.0.0.0', 'localhost', '::1', 'evil.example'])(
    'refuses %s, naming the nothing-public guardrail',
    (host) => {
      let thrown: unknown;
      try {
        assertLoopbackHost(host);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(NonLoopbackHostError);
      const message = (thrown as NonLoopbackHostError).message;
      expect(message).toContain('guardrail');
      expect(message).toContain('nothing public');
    },
  );
});

describe('createRunLock', () => {
  it('acquires when empty, and 409s a second acquire naming the running command', () => {
    const lock = createRunLock();
    expect(lock.current).toBeNull();

    expect(lock.acquire('pipeline')).toEqual({ ok: true });
    expect(lock.current?.command).toBe('pipeline');

    expect(lock.acquire('demo')).toEqual({ ok: false, status: 409, running: 'pipeline' });
    // A rejected acquire must not disturb the held run.
    expect(lock.current?.command).toBe('pipeline');

    lock.release();
    expect(lock.current).toBeNull();
    expect(lock.acquire('demo')).toEqual({ ok: true });
  });
});

describe('resolvePublicPath', () => {
  it('serves index.html for the root path', () => {
    expect(resolvePublicPath('/')).toBe(join(PUBLIC_ROOT, 'index.html'));
  });

  it('resolves a plain asset path', () => {
    expect(resolvePublicPath('/index.css')).toBe(join(PUBLIC_ROOT, 'index.css'));
  });

  it('refuses a literal ..', () => {
    expect(resolvePublicPath('/../../.env')).toBeNull();
    expect(resolvePublicPath('/../package.json')).toBeNull();
  });

  it('refuses a URL-encoded ..', () => {
    expect(resolvePublicPath('/%2e%2e/%2e%2e/.env')).toBeNull();
    expect(resolvePublicPath('/..%2f..%2f.env')).toBeNull();
  });

  it('refuses an absolute path', () => {
    expect(resolvePublicPath(resolve(repoRoot, 'package.json'))).toBeNull();
  });

  it('refuses a null byte', () => {
    expect(resolvePublicPath('/index.html\0.png')).toBeNull();
  });

  it('refuses a malformed percent-encoding rather than throwing', () => {
    expect(resolvePublicPath('/%')).toBeNull();
  });
});

describe('the running server', () => {
  let handle: ConsoleHandle;
  let config: ResolvedConfig;

  beforeAll(async () => {
    config = resolveConfig();
    handle = await startConsole({ host: '127.0.0.1', port: 0 }, config);
  });

  afterAll(async () => {
    handle.server.closeAllConnections();
    await new Promise<void>((done) => handle.server.close(() => done()));
  });

  it('binds to the loopback address, not 0.0.0.0 — acceptance criterion 2', () => {
    const address = handle.server.address();
    expect(address).not.toBeNull();
    expect(typeof address).toBe('object');
    expect((address as AddressInfo).address).toBe('127.0.0.1');
  });

  it('answers GET /api/health', async () => {
    const response = await fetch(`${handle.url}/api/health`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      ok: true,
      version: expect.any(String),
      dataDir: config.dataDir,
      groundTruthDir: config.groundTruthDir,
    });
  });

  it('serves the static index page', async () => {
    const response = await fetch(handle.url + '/');
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(await response.text()).toContain('Operator console');
  });

  it('404s a .. escape — never a file, per the issue Verification block', async () => {
    const response = await fetch(`${handle.url}/../../.env`);
    expect(response.status).toBe(404);
  });

  it('404s a URL-encoded .. escape', async () => {
    const response = await fetch(`${handle.url}/%2e%2e/%2e%2e/.env`);
    expect(response.status).toBe(404);
  });

  it('404s an unknown path', async () => {
    const response = await fetch(`${handle.url}/nope.html`);
    expect(response.status).toBe(404);
  });

  it('404s an unknown /api/ route rather than falling through to static files', async () => {
    const response = await fetch(`${handle.url}/api/does-not-exist`);
    expect(response.status).toBe(404);
  });

  it('refuses to start a second server on a non-loopback host — acceptance criterion 3', async () => {
    await expect(startConsole({ host: '0.0.0.0', port: 0 }, config)).rejects.toBeInstanceOf(
      NonLoopbackHostError,
    );
  });
});

/**
 * OC-04. `runner.test.ts` covers the allowlist, argument construction, the
 * run lock, and child teardown directly. These tests only prove the HTTP
 * wiring on top of it: routing, status codes, and SSE framing. Every command
 * used here is `queue` (read-only, fast) or a command deliberately expected
 * to be *rejected* before it ever spawns (`doctor`, `eval --split=test`) —
 * chosen so this suite can never write to, or delete, real repository state.
 */
describe('POST /api/run and DELETE /api/run', () => {
  let handle: ConsoleHandle;

  beforeAll(async () => {
    handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
  });

  afterAll(async () => {
    handle.server.closeAllConnections();
    await new Promise<void>((done) => handle.server.close(() => done()));
  });

  const postRun = (body: unknown): Promise<Response> =>
    fetch(`${handle.url}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  it('400s a command outside the allowlist — never reaches a spawn', async () => {
    const response = await postRun({ command: 'rm -rf /' });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: string };
    expect(body.error).toMatch(/allowlist/);
  });

  it("400s eval --split=test — the issue's own curl example", async () => {
    const response = await postRun({ command: 'eval', split: 'test' });
    expect(response.status).toBe(400);
  });

  it('400s malformed JSON rather than crashing the server', async () => {
    const response = await fetch(`${handle.url}/api/run`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    expect(response.status).toBe(400);

    // The server is still alive and answering normally afterwards.
    const health = await fetch(`${handle.url}/api/health`);
    expect(health.status).toBe(200);
  });

  it('streams a real command over SSE to a terminal exit event, 409s a concurrent second run, then frees the lock', async () => {
    const first = await postRun({ command: 'queue' });
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toContain('text/event-stream');

    // The lock is already held server-side by the time `fetch` resolves
    // (headers are written after `startCommand` acquires it) — no race.
    const second = await postRun({ command: 'doctor' });
    expect(second.status).toBe(409);
    const secondBody = (await second.json()) as { running: string };
    expect(secondBody.running).toBe('queue');

    const firstText = await first.text();
    expect(firstText).toContain('event: exit');
    expect(firstText).toMatch(/data: ?\{"code":0/);

    // The lock is free again once the stream has ended.
    const third = await postRun({ command: 'queue' });
    expect(third.status).toBe(200);
    await third.text();
  });

  it('DELETE 404s when idle, and cancels cleanly when a run is live', async () => {
    const idle = await fetch(`${handle.url}/api/run`, { method: 'DELETE' });
    expect(idle.status).toBe(404);

    const run = await postRun({ command: 'queue' });
    expect(run.status).toBe(200);

    // `queue` is fast and read-only by design, so there is an inherent race
    // between this DELETE and the child finishing on its own — both are
    // correct outcomes. What must hold regardless is that DELETE never
    // errors and the stream always reaches a terminal `exit` event.
    const cancel = await fetch(`${handle.url}/api/run`, { method: 'DELETE' });
    expect([200, 404]).toContain(cancel.status);

    const text = await run.text();
    expect(text).toContain('event: exit');
  });
});
