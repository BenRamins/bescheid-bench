import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { comparatorFor, EVAL_FIELDS } from '../eval/match.ts';
import { evaluateSplit } from '../eval/metrics.ts';
import { buildEvalRun, writeEvalRun, type EvalRun } from '../eval/record.ts';
import { provenanceBanner } from '../eval/report.ts';
import { readAllResults } from '../extract/results.ts';
import { readLabels } from '../golden/labels.ts';
import { dataPaths, resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { buildEvalLatest, evalMatchRules, findLatestEvalRun } from './metrics-view.ts';
import { startConsole, type ConsoleHandle } from './server.ts';

/**
 * OC-06 acceptance criteria: banner byte-equality (1), DOM ordering (2), and
 * three-decimal agreement with `evaluateSplit` over a fixture run record (3),
 * plus `unprocessed > 0` surfaced (4) and the no-run-record view (5).
 *
 * `$DATA_DIR` is always an isolated temp directory per test — never the
 * shared fixture tree — so "no run record" and "which one is newest" are
 * fully test-controlled. The ground truth (`$GROUND_TRUTH_DIR`, and
 * therefore `readLabels()`) is left untouched: it stays the real shared
 * fixture corpus `vitest.global-setup.ts` already guarantees is complete, so
 * the banner and field numbers this suite compares against are the genuine
 * ones `pnpm eval --split=dev` would print, not hand-typed stand-ins.
 */

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchConfig(): ResolvedConfig {
  const dir = mkdtempSync(join(tmpdir(), 'metrics-view-'));
  scratch.push(dir);
  return { ...resolveConfig(), dataDir: dir };
}

async function closeHandle(handle: ConsoleHandle): Promise<void> {
  handle.server.closeAllConnections();
  await new Promise<void>((done) => handle.server.close(() => done()));
}

/** A minimal, schema-valid `EvalRun`, so tests can override just what they're testing. */
function fixtureRun(overrides: Partial<EvalRun> = {}): EvalRun {
  return {
    run_id: 'fixture01',
    split: 'dev',
    ran_at: '2026-01-01T00:00:00.000Z',
    corpus_provenance: 'synthetic',
    ocr_adapter: 'fixture',
    llm_adapter: 'fixture',
    llm_modes: ['fixture'],
    models: ['fixture-model'],
    prompt_versions: ['p-01'],
    gate_threshold: 0.85,
    counts: { documents: 4, results: 4, auto: 3, needs_review: 1, unprocessed: 0 },
    fields: EVAL_FIELDS.map((field) => ({
      field,
      precision: 1,
      recall: 1,
      n: 4,
      tp: 4,
      fp: 0,
      fn: 0,
      unlabelled: 0,
    })),
    ...overrides,
  };
}

/**
 * Builds a real `EvalRun` from the shared fixture labels/results — the same
 * inputs `pnpm eval --split=dev` reads — and writes it into `config`'s
 * (isolated) `results/`, so the numbers under test are never hand-typed.
 */
function writeFixtureRun(config: ResolvedConfig, ranAt: string) {
  const labels = readLabels();
  const results = readAllResults(resolveConfig());
  const report = evaluateSplit(labels, results, 'dev');
  const run = buildEvalRun(report, labels, results, config, ranAt);
  writeEvalRun(run, config);
  return { run, report };
}

describe('findLatestEvalRun', () => {
  it('is null when $DATA_DIR/results does not exist at all', () => {
    expect(findLatestEvalRun(scratchConfig(), 'dev')).toBeNull();
  });

  it('is null when the directory exists but has no eval-<split>-*.json file', () => {
    const config = scratchConfig();
    const dir = dataPaths(config).results;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'syn-1-000.json'), '{}', 'utf8');
    expect(findLatestEvalRun(config, 'dev')).toBeNull();
  });

  it('picks the run with the greatest ran_at among several candidates', () => {
    const config = scratchConfig();
    const dir = dataPaths(config).results;
    mkdirSync(dir, { recursive: true });
    const older = fixtureRun({ run_id: 'aaaaaaaaaa', ran_at: '2026-01-01T00:00:00.000Z' });
    const newer = fixtureRun({ run_id: 'bbbbbbbbbb', ran_at: '2026-06-01T00:00:00.000Z' });
    writeFileSync(join(dir, `eval-dev-${older.run_id}.json`), JSON.stringify(older), 'utf8');
    writeFileSync(join(dir, `eval-dev-${newer.run_id}.json`), JSON.stringify(newer), 'utf8');

    const found = findLatestEvalRun(config, 'dev');
    expect(found?.run.run_id).toBe('bbbbbbbbbb');
    expect(found?.file).toBe(`eval-dev-${newer.run_id}.json`);
  });

  it('skips a corrupt file and still finds a valid one', () => {
    const config = scratchConfig();
    const dir = dataPaths(config).results;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'eval-dev-zzzzzzzzzz.json'), '{not json', 'utf8');
    const valid = fixtureRun({ run_id: 'cccccccccc', ran_at: '2026-01-01T00:00:00.000Z' });
    writeFileSync(join(dir, `eval-dev-${valid.run_id}.json`), JSON.stringify(valid), 'utf8');

    expect(findLatestEvalRun(config, 'dev')?.run.run_id).toBe('cccccccccc');
  });

  it('ignores a different split\'s file', () => {
    const config = scratchConfig();
    const dir = dataPaths(config).results;
    mkdirSync(dir, { recursive: true });
    const testRun = fixtureRun({ run_id: 'dddddddddd', split: 'test' });
    writeFileSync(join(dir, `eval-test-${testRun.run_id}.json`), JSON.stringify(testRun), 'utf8');
    expect(findLatestEvalRun(config, 'dev')).toBeNull();
  });
});

describe('evalMatchRules', () => {
  it('mirrors comparatorFor for every EVAL_FIELDS entry, verbatim', () => {
    expect(evalMatchRules()).toEqual(
      EVAL_FIELDS.map((field) => ({ field, rule: comparatorFor(field).rule })),
    );
  });
});

describe('buildEvalLatest', () => {
  it('refuses a split other than dev', () => {
    const result = buildEvalLatest(scratchConfig(), 'test');
    expect(result.ok).toBe(false);
    expect(!result.ok && result.status).toBe(400);
  });

  it('404s with the banner when no run record exists yet', () => {
    const result = buildEvalLatest(scratchConfig(), null);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error('expected a 404');
    expect(result.status).toBe(404);
    if (result.status !== 404) throw new Error('expected a 404');
    expect(result.banner).toBe(provenanceBanner(readLabels()));
    expect(result.message).toMatch(/pnpm eval --split=dev/);
  });

  it(
    'returns a banner byte-identical to provenanceBanner(labels), and field ' +
      'numbers matching evaluateSplit to three decimals, for the same run record',
    () => {
      const config = scratchConfig();
      const { report } = writeFixtureRun(config, '2026-02-02T00:00:00.000Z');

      const result = buildEvalLatest(config, 'dev');
      expect(result.ok).toBe(true);
      if (!result.ok) throw new Error('expected a run record');

      expect(result.body.banner).toBe(provenanceBanner(readLabels()));

      for (const row of report.rows) {
        const apiRow = result.body.run.fields.find((f) => f.field === row.field);
        expect(apiRow, row.field).toBeDefined();
        expect(apiRow?.precision.toFixed(3)).toBe(row.precision.toFixed(3));
        expect(apiRow?.recall.toFixed(3)).toBe(row.recall.toFixed(3));
        expect(apiRow?.n).toBe(row.n);
      }

      expect(result.body.matchRules).toEqual(
        EVAL_FIELDS.map((field) => ({ field, rule: comparatorFor(field).rule })),
      );
    },
  );

  it('surfaces unprocessed > 0 rather than omitting it', () => {
    const config = scratchConfig();
    const dir = dataPaths(config).results;
    mkdirSync(dir, { recursive: true });
    const run = fixtureRun({
      run_id: 'eeeeeeeeee',
      ran_at: '2026-03-03T00:00:00.000Z',
      counts: { documents: 10, results: 4, auto: 3, needs_review: 1, unprocessed: 6 },
    });
    writeFileSync(join(dir, `eval-dev-${run.run_id}.json`), JSON.stringify(run), 'utf8');

    const result = buildEvalLatest(config, 'dev');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.body.run.counts.unprocessed).toBe(6);
  });
});

describe('GET /api/eval/latest — HTTP wiring', () => {
  it('400s an unreachable split', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, scratchConfig());
    try {
      const response = await fetch(`${handle.url}/api/eval/latest?split=test`);
      expect(response.status).toBe(400);
    } finally {
      await closeHandle(handle);
    }
  });

  it('404s with a banner against an isolated, empty results/', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, scratchConfig());
    try {
      const response = await fetch(`${handle.url}/api/eval/latest?split=dev`);
      expect(response.status).toBe(404);
      const body = (await response.json()) as { error: string; banner: string };
      expect(typeof body.banner).toBe('string');
      expect(body.error).toMatch(/pnpm eval --split=dev/);
    } finally {
      await closeHandle(handle);
    }
  });

  it('200s with the run body once a record exists', async () => {
    const config = scratchConfig();
    writeFixtureRun(config, '2026-04-04T00:00:00.000Z');
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, config);
    try {
      const response = await fetch(`${handle.url}/api/eval/latest?split=dev`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        run: { fields: unknown[] };
        matchRules: unknown[];
      };
      expect(body.run.fields.length).toBe(EVAL_FIELDS.length);
      expect(body.matchRules.length).toBe(EVAL_FIELDS.length);
    } finally {
      await closeHandle(handle);
    }
  });
});

describe('static index.html — the banner precedes the table in DOM order', () => {
  it('places #metrics-banner before #metrics-table in raw document order', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const html = await (await fetch(handle.url + '/')).text();
      const bannerIndex = html.indexOf('id="metrics-banner"');
      const tableIndex = html.indexOf('id="metrics-table"');
      expect(bannerIndex).toBeGreaterThan(-1);
      expect(tableIndex).toBeGreaterThan(-1);
      expect(bannerIndex).toBeLessThan(tableIndex);
    } finally {
      await closeHandle(handle);
    }
  });
});
