import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EVAL_FIELDS } from '../eval/match.ts';
import { writeEvalRun, type EvalRun } from '../eval/record.ts';
import { provenanceBanner } from '../eval/report.ts';
import { readLabels } from '../golden/labels.ts';
import { readSeal, SEAL_FLAG } from '../golden/seal.ts';
import { dataPaths, resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { repoRoot } from '../meta/env.ts';
import { applySealRead, buildSealStatus } from './seal-view.ts';
import { startConsole, type ConsoleHandle } from './server.ts';

/**
 * OC-05 acceptance criteria. Every mutating call in this file passes its own
 * scratch seal `path` — never `repoPaths.seal`'s live default, even though
 * `vitest.global-setup.ts` already redirects that default under the
 * disposable `test-fixtures/` tree. That tree is shared and cached across
 * the whole suite and across repeated `pnpm test` runs, and this file's
 * whole subject is a counter that must never move by accident — the same
 * reasoning `server.test.ts`'s OC-04 suite gives for never letting
 * `eval --split=test` actually run there.
 */

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchSealPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'seal-view-'));
  scratch.push(dir);
  return join(dir, 'SEAL.md');
}

function scratchConfig(): ResolvedConfig {
  const dir = mkdtempSync(join(tmpdir(), 'seal-view-data-'));
  scratch.push(dir);
  return { ...resolveConfig(), dataDir: dir };
}

async function closeHandle(handle: ConsoleHandle): Promise<void> {
  handle.server.closeAllConnections();
  await new Promise<void>((done) => handle.server.close(() => done()));
}

/** A minimal, schema-valid `EvalRun` for the test split, so tests override just what they're testing. */
function fixtureTestRun(overrides: Partial<EvalRun> = {}): EvalRun {
  return {
    run_id: 'fixturetest',
    split: 'test',
    ran_at: '2026-01-01T00:00:00.000Z',
    corpus_provenance: 'synthetic',
    ocr_adapter: 'fixture',
    llm_adapter: 'fixture',
    llm_modes: ['fixture'],
    models: ['fixture-model'],
    prompt_versions: ['p-01'],
    gate_threshold: 0.85,
    counts: { documents: 2, results: 2, auto: 2, needs_review: 0, unprocessed: 0 },
    fields: EVAL_FIELDS.map((field) => ({
      field,
      precision: 1,
      recall: 1,
      n: 2,
      tp: 2,
      fp: 0,
      fn: 0,
      unlabelled: 0,
    })),
    ...overrides,
  };
}

describe('buildSealStatus', () => {
  it('reads an unsealed scratch path as zero reads, no log', () => {
    const status = buildSealStatus(scratchSealPath());
    expect(status.reads).toBe(0);
    expect(status.readLog).toEqual([]);
  });

  it('never writes — repeated calls leave the file untouched (ten reloads, acceptance criterion 3)', () => {
    const path = scratchSealPath();
    writeFileSync(path, '# not a real seal\ntest_reads: 3\n', 'utf8');
    const before = readFileSync(path, 'utf8');
    for (let i = 0; i < 10; i++) buildSealStatus(path);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });
});

describe('applySealRead', () => {
  it('refuses a non-object body without crashing', () => {
    const path = scratchSealPath();
    const config = scratchConfig();
    expect(applySealRead(null, config, path).ok).toBe(false);
    expect(applySealRead('nope', config, path).ok).toBe(false);
    expect(applySealRead(42, config, path).ok).toBe(false);
    expect(readSeal(path).reads).toBe(0);
  });

  it('refuses a near-miss flag — wrong case, padded, truncated, or the wrong type — acceptance criterion 2', () => {
    const path = scratchSealPath();
    const config = scratchConfig();
    const nearMisses: unknown[] = [
      undefined,
      '-i-am-reading-the-seal',
      '--I-AM-READING-THE-SEAL',
      '--i-am-reading-the-seal ',
      ' --i-am-reading-the-seal',
      '--i-am-reading-the-sea',
      SEAL_FLAG + SEAL_FLAG,
      null,
      123,
      true,
      [SEAL_FLAG],
    ];
    for (const confirm of nearMisses) {
      const result = applySealRead({ confirm }, config, path);
      expect(result.ok, String(confirm)).toBe(false);
      if (!result.ok) expect(result.status).toBe(400);
    }
    const onDisk = readSeal(path);
    expect(onDisk.reads).toBe(0);
    expect(onDisk.readLog).toEqual([]);
  });

  it('records exactly one read on the exact flag, naming console as the surface', () => {
    const path = scratchSealPath();
    const result = applySealRead({ confirm: SEAL_FLAG }, scratchConfig(), path);
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('expected a recorded read');

    expect(result.body.seal.reads).toBe(1);
    expect(result.body.seal.readLog).toHaveLength(1);
    expect(result.body.seal.readLog[0]).toContain(SEAL_FLAG);
    expect(result.body.seal.readLog[0]).toContain('console');

    // What applySealRead returned is exactly what landed on disk.
    const onDisk = readSeal(path);
    expect(onDisk.reads).toBe(1);
    expect(onDisk.readLog).toEqual(result.body.seal.readLog);
  });

  it('accumulates across repeated deliberate reads — never resets, PRD invariant 3', () => {
    const path = scratchSealPath();
    const config = scratchConfig();
    applySealRead({ confirm: SEAL_FLAG }, config, path);
    applySealRead({ confirm: SEAL_FLAG }, config, path);
    const third = applySealRead({ confirm: SEAL_FLAG }, config, path);
    expect(third.ok).toBe(true);
    if (third.ok) {
      expect(third.body.seal.reads).toBe(3);
      expect(third.body.seal.readLog).toHaveLength(3);
    }
  });

  it('carries the provenance banner — PRD invariant 2', () => {
    const result = applySealRead({ confirm: SEAL_FLAG }, scratchConfig(), scratchSealPath());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.body.banner).toBe(provenanceBanner(readLabels()));
  });

  it('reveals run: null, file: null when no test-split run record exists yet', () => {
    const result = applySealRead({ confirm: SEAL_FLAG }, scratchConfig(), scratchSealPath());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.body.run).toBeNull();
      expect(result.body.file).toBeNull();
    }
  });

  it("reveals the latest eval-test-*.json once one exists — the door this issue guards", () => {
    const path = scratchSealPath();
    const config = scratchConfig();
    mkdirSync(dataPaths(config).results, { recursive: true });
    writeEvalRun(fixtureTestRun(), config);

    const result = applySealRead({ confirm: SEAL_FLAG }, config, path);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.body.run?.split).toBe('test');
      expect(result.body.run?.fields.length).toBe(EVAL_FIELDS.length);
      expect(result.body.file).toBe('eval-test-fixturetest.json');
    }
  });

  it('ignores a dev-split run record — only a test-split record counts as the revealed number', () => {
    const path = scratchSealPath();
    const config = scratchConfig();
    mkdirSync(dataPaths(config).results, { recursive: true });
    writeEvalRun(fixtureTestRun({ run_id: 'devrun', split: 'dev' }), config);

    const result = applySealRead({ confirm: SEAL_FLAG }, config, path);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.body.run).toBeNull();
  });
});

describe('recordSealRead is the only writer under src/console — acceptance criterion 4', () => {
  it('is referenced nowhere in src/console except seal-view.ts', () => {
    const dir = resolve(repoRoot, 'src', 'console');
    const offenders: string[] = [];
    for (const entry of readdirSync(dir)) {
      if (!entry.endsWith('.ts') || entry.endsWith('.test.ts') || entry === 'seal-view.ts') continue;
      const source = readFileSync(join(dir, entry), 'utf8');
      if (source.includes('recordSealRead')) offenders.push(entry);
    }
    expect(offenders).toEqual([]);
  });
});

describe('GET /api/seal and POST /api/seal/read — HTTP wiring', () => {
  // Only the read-only GET and the always-inert refusal path run against the
  // real server here. A 200 from POST /api/seal/read would call the real
  // recordSealRead against repoPaths.seal — which vitest.global-setup.ts
  // redirects to test-fixtures/, but that tree is shared and cached across
  // the whole suite, so incrementing it from an HTTP test would pollute
  // every later run. The success path is proven above, at the
  // applySealRead level, against a fully disposable per-test path instead.

  it('GET /api/seal 200s with the seal shape', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const response = await fetch(`${handle.url}/api/seal`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { reads: number; readLog: string[] };
      expect(typeof body.reads).toBe('number');
      expect(Array.isArray(body.readLog)).toBe(true);
    } finally {
      await closeHandle(handle);
    }
  });

  it('POST /api/seal/read 400s a mistyped flag and records nothing', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const before = await (await fetch(`${handle.url}/api/seal`)).json();
      const response = await fetch(`${handle.url}/api/seal/read`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ confirm: 'i-am-reading-the-seal' }),
      });
      expect(response.status).toBe(400);
      const after = await (await fetch(`${handle.url}/api/seal`)).json();
      expect(after).toEqual(before);
    } finally {
      await closeHandle(handle);
    }
  });

  it('serves the /seal page, distinct from the index page', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const response = await fetch(`${handle.url}/seal`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/html');
      const html = await response.text();
      expect(html).toContain(SEAL_FLAG);
    } finally {
      await closeHandle(handle);
    }
  });
});

describe('static index.html — no shortcut to the seal next to "Evaluate dev"', () => {
  it('the metrics card does not link to /seal — acceptance criterion 1 needs a separate path', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const html = await (await fetch(handle.url + '/')).text();
      const metricsStart = html.indexOf('id="metrics-heading"');
      const metricsEnd = html.indexOf('</section>', metricsStart);
      expect(html.slice(metricsStart, metricsEnd)).not.toContain('/seal');
      expect(html).toContain('/seal');
    } finally {
      await closeHandle(handle);
    }
  });
});
