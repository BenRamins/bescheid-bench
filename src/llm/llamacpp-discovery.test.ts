import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  candidatePorts,
  discoverLlamaCpp,
  probeLlamaCpp,
  readContextSize,
} from './llamacpp-discovery.ts';

/**
 * Port discovery is the part of this backend most likely to rot silently: it
 * reads filenames written by a program this repo does not control, and when it
 * gets them wrong the symptom is a *quiet* fallback to fixtures — a run that
 * looks fine and measures nothing. So the filename grammar is pinned here.
 */

/** A dead port. Nothing may listen on 1, so a probe against it always fails. */
const DEAD = 1;

let open: Server | null = null;
const temps: string[] = [];

afterEach(async () => {
  if (open !== null) await new Promise<void>((done) => open!.close(() => done()));
  open = null;
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function logDir(names: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'llama-logs-'));
  temps.push(dir);
  for (const name of names) writeFileSync(join(dir, name), 'stub log\n', 'utf8');
  return dir;
}

/** A stand-in llama-server, so discovery is exercised without a 22 GB model. */
async function stubServer(
  modelId: string | null = 'stub/model',
  props: unknown = { default_generation_settings: { n_ctx: 4096 } },
): Promise<{ origin: string; port: number }> {
  const server = createServer((request, response) => {
    if (request.url === '/v1/models') {
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify(modelId === null ? { data: [] } : { data: [{ id: modelId }] }));
      return;
    }
    if (request.url === '/props') {
      if (props === null) {
        response.writeHead(404).end();
        return;
      }
      response
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify(props));
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  open = server;
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { origin: `http://127.0.0.1:${port}`, port };
}

describe('candidatePorts', () => {
  it('reads the port out of a launch log filename', () => {
    const dir = logDir(['llama-1785575040-port-15357-try0.log']);
    expect(candidatePorts(dir)).toEqual([
      {
        port: 15357,
        startedAt: 1785575040,
        attempt: 0,
        source: join(dir, 'llama-1785575040-port-15357-try0.log'),
      },
    ]);
  });

  it('puts the most recent launch first, not the most recently written log', () => {
    const dir = logDir([
      'llama-1785575040-port-15357-try0.log',
      'llama-1785599999-port-22001-try0.log',
      'llama-1785500000-port-9999-try0.log',
    ]);
    expect(candidatePorts(dir).map((c) => c.port)).toEqual([22001, 15357, 9999]);
  });

  it('prefers the later attempt of a single launch', () => {
    const dir = logDir([
      'llama-1785575040-port-15357-try0.log',
      'llama-1785575040-port-15358-try1.log',
    ]);
    expect(candidatePorts(dir).map((c) => c.port)).toEqual([15358, 15357]);
  });

  it('lists a reused port once', () => {
    const dir = logDir([
      'llama-1785575040-port-15357-try0.log',
      'llama-1785599999-port-15357-try0.log',
    ]);
    expect(candidatePorts(dir).map((c) => c.port)).toEqual([15357]);
  });

  it('ignores files that are not launch logs', () => {
    const dir = logDir(['notes.txt', 'llama-server.pid', 'llama-port-15357.log']);
    expect(candidatePorts(dir)).toEqual([]);
  });

  it('ignores a port outside the legal range', () => {
    const dir = logDir(['llama-1785575040-port-70000-try0.log']);
    expect(candidatePorts(dir)).toEqual([]);
  });

  it('treats a missing log directory as no candidates, not an error', () => {
    expect(candidatePorts(join(tmpdir(), 'no-such-unsloth-dir-9f3a'))).toEqual([]);
  });
});

describe('probeLlamaCpp', () => {
  it('returns the loaded model id, which is why no *_MODEL setting exists', async () => {
    const stub = await stubServer('unsloth/Qwen3.6-35B-A3B-GGUF');
    expect(await probeLlamaCpp(stub.origin, 1000)).toBe('unsloth/Qwen3.6-35B-A3B-GGUF');
  });

  it('still counts as alive when the server names no model', async () => {
    const stub = await stubServer(null);
    expect(await probeLlamaCpp(stub.origin, 1000)).toContain('unknown');
  });

  it('returns null when nothing is listening', async () => {
    expect(await probeLlamaCpp(`http://127.0.0.1:${DEAD}`, 500)).toBeNull();
  });
});

describe('readContextSize', () => {
  it('reads the per-slot context window, which is what refuses a long document', async () => {
    const stub = await stubServer('m', { default_generation_settings: { n_ctx: 4096 } });
    expect(await readContextSize(stub.origin, 1000)).toBe(4096);
  });

  it('returns null rather than failing when the server will not say', async () => {
    const stub = await stubServer('m', null);
    expect(await readContextSize(stub.origin, 1000)).toBeNull();
  });

  it('returns null when nothing is listening', async () => {
    expect(await readContextSize(`http://127.0.0.1:${DEAD}`, 500)).toBeNull();
  });
});

describe('discoverLlamaCpp', () => {
  it('takes LLAMACPP_BASE_URL over anything the log directory says', async () => {
    const stub = await stubServer('override/model');
    const dir = logDir(['llama-1785599999-port-15357-try0.log']);

    const found = await discoverLlamaCpp({
      logDir: dir,
      env: { LLAMACPP_BASE_URL: stub.origin },
      timeoutMs: 1000,
      defaultPort: DEAD,
    });

    expect(found).toEqual({
      baseUrl: stub.origin,
      model: 'override/model',
      discoveredVia: 'LLAMACPP_BASE_URL',
      contextTokens: 4096,
    });
  });

  it('walks past a stale log to the port that answers', async () => {
    const stub = await stubServer();
    // The stale entry is newer, so it is tried first and must be rejected by the
    // probe rather than trusted by its timestamp.
    const dir = logDir([
      `llama-1785599999-port-${DEAD}-try0.log`,
      `llama-1785575040-port-${stub.port}-try0.log`,
    ]);

    const found = await discoverLlamaCpp({ logDir: dir, env: {}, timeoutMs: 1000, defaultPort: DEAD });

    expect(found?.baseUrl).toBe(stub.origin);
    expect(found?.discoveredVia).toContain(`port-${stub.port}`);
  });

  it('falls back to the llama.cpp default port when no log names a live server', async () => {
    const stub = await stubServer();
    const found = await discoverLlamaCpp({
      logDir: logDir([]),
      env: {},
      // P15: this file now also runs concurrently with ~27 others (vitest.config.ts
      // 'parallel' project). The probe itself is a loopback round-trip and stays
      // fast; 1000ms was tight enough to flake once under real concurrent load —
      // event-loop scheduling delay under contention, not the request itself —
      // observed and reproduced during that change. 5000ms is headroom, not a
      // weaker assertion: a live stub still answers in low milliseconds.
      timeoutMs: 5000,
      defaultPort: stub.port,
    });
    expect(found?.baseUrl).toBe(stub.origin);
    expect(found?.discoveredVia).toContain('default port');
  });

  it('returns null when nothing is live — the fallback to fixtures is normal', async () => {
    const found = await discoverLlamaCpp({
      logDir: logDir([`llama-1785599999-port-${DEAD}-try0.log`]),
      env: {},
      timeoutMs: 500,
      defaultPort: DEAD,
    });
    expect(found).toBeNull();
  });

  it('reports a dead LLAMACPP_BASE_URL as null instead of scanning behind it', async () => {
    const stub = await stubServer();
    const found = await discoverLlamaCpp({
      logDir: logDir([`llama-1785599999-port-${stub.port}-try0.log`]),
      env: { LLAMACPP_BASE_URL: `http://127.0.0.1:${DEAD}` },
      timeoutMs: 500,
      defaultPort: DEAD,
    });
    // An explicit endpoint that is down is an operator error worth surfacing,
    // not a cue to go and use a different model than the one they named.
    expect(found).toBeNull();
  });
});
