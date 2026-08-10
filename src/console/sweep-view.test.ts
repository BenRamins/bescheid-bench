import { mkdtempSync, rmSync } from 'node:fs';
import { rulesScoreOnly } from '../confidence/signals.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PipelineResult } from '../contracts/result.ts';
import { provenanceBanner } from '../eval/report.ts';
import { loadThresholds, sweep } from '../eval/sweep.ts';
import { readAllResults, writeResult } from '../extract/results.ts';
import { readLabels } from '../golden/labels.ts';
import { resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { startConsole, type ConsoleHandle } from './server.ts';
import { buildSweepView, formatSweepPrecision } from './sweep-view.ts';

/**
 * OC-07 acceptance criteria: agreement with `sweep()` — the same computation
 * `pnpm eval --sweep` prints — to three decimals (1), the `>=` gate boundary
 * holding at every configured threshold (2), `—` rather than `0.000` at zero
 * coverage (3), and the provenance banner, same rule as issue 06 (5).
 * Criterion 4 (the wrong-deadlines highlight) is a CSS/client-JS concern with
 * no server-side number to assert on — see `index.css`'s `.stat-flag`/
 * `.nonzero` rules and `index.js`'s `renderSweepRow`/`renderSweepTable`.
 *
 * `$DATA_DIR` is an isolated temp directory per test, same discipline as
 * `metrics-view.test.ts` and `queue-view.test.ts` — except for the dedicated
 * "against the real corpus" block below, which deliberately reads the real,
 * shared `$DATA_DIR/results/` the same way `sweep.test.ts`'s own "against the
 * real corpus" section does, because acceptance criterion 1 is specifically
 * about agreement with the real `pnpm eval --sweep` output.
 */

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchConfig(): ResolvedConfig {
  const dir = mkdtempSync(join(tmpdir(), 'sweep-view-'));
  scratch.push(dir);
  return { ...resolveConfig(), dataDir: dir };
}

async function closeHandle(handle: ConsoleHandle): Promise<void> {
  handle.server.closeAllConnections();
  await new Promise<void>((done) => handle.server.close(() => done()));
}

/**
 * A minimal, schema-valid `PipelineResult` for the real dev-split doc
 * `syn-1-000` (see `golden/labels.jsonl`) — so writing it into an isolated,
 * otherwise-empty `results/` directory makes it the *only* document `sweep()`
 * can see, while still being a document `sweep()` recognises (it joins
 * results to labels by `doc_id` within the split; a made-up id would just be
 * silently ignored).
 */
function result(overrides: Partial<PipelineResult> = {}): PipelineResult {
  return {
    doc_id: 'syn-1-000',
    sha256: 'a'.repeat(64),
    split: 'dev',
    tier: 'clean',
    doctype: 'grundsteuer_messbetrag',
    doctype_reason: 'remedy phrase "Einspruch"',
    fields: {
      issuing_authority: { value: 'x', confidence: 0.9, source_span: null },
      aktenzeichen: { value: 'x', confidence: 0.9, source_span: null },
      bescheid_date: { value: '2026-03-10', confidence: 0.9, source_span: null },
    },
    deadline_end: '2026-04-13',
    deadline_status: 'resolved',
    rule_applied: '§ 355 Abs. 1 AO',
    service_assumption: 'ordinary_post',
    service_date: '2026-03-13',
    steps: [],
    bundesland: 'Bayern',
    unresolved_reason: null,
    checks: [],
    signals: { ocr: 0.9, schema: 0.9, rules: rulesScoreOnly(0.9) },
    document_confidence: 0.9,
    gate_decision: 'auto',
    gate_reason: 'fine',
    gate_threshold: 0.85,
    provenance: {
      ocr_adapter: 'local',
      ocr_source: 'text_layer',
      ocr_confidence: 0.98,
      llm_adapter: 'fixture',
      llm_mode: 'fixture:derived',
      model: 'none',
      endpoint: null,
      prompt_version: 'extract.v2',
      repaired: false,
    },
    extracted_at: '2026-07-29T00:00:00.000Z',
    ...overrides,
  };
}

describe('formatSweepPrecision — acceptance criterion 3', () => {
  it('renders — for null, never 0.000', () => {
    expect(formatSweepPrecision(null)).toBe('—');
    expect(formatSweepPrecision(null)).not.toBe('0.000');
  });

  it('renders three decimals for a real ratio, including exactly zero', () => {
    expect(formatSweepPrecision(1)).toBe('1.000');
    expect(formatSweepPrecision(2 / 3)).toBe('0.667');
    expect(formatSweepPrecision(0)).toBe('0.000');
  });
});

describe('buildSweepView', () => {
  it('refuses a split other than dev', () => {
    const view = buildSweepView(scratchConfig(), 'test');
    expect(view.ok).toBe(false);
    if (view.ok) throw new Error('expected a refusal');
    expect(view.status).toBe(400);
    expect(view.message).toMatch(/issue 05/);
  });

  it('carries the provenance banner, byte-identical — same rule as issue 06, acceptance criterion 5', () => {
    const view = buildSweepView(scratchConfig(), 'dev');
    expect(view.ok).toBe(true);
    if (view.ok) expect(view.body.banner).toBe(provenanceBanner(readLabels()));
  });

  it('returns exactly one row per configured threshold, in ascending order', () => {
    const view = buildSweepView(scratchConfig(), 'dev');
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    expect(view.body.rows.map((row) => row.threshold)).toEqual(loadThresholds());
  });

  it('renders — not 0.000 at every threshold when no results exist yet', () => {
    const view = buildSweepView(scratchConfig(), 'dev');
    expect(view.ok).toBe(true);
    if (!view.ok) return;
    for (const row of view.body.rows) {
      expect(row.precision).toBeNull();
      expect(formatSweepPrecision(row.precision)).toBe('—');
      expect(formatSweepPrecision(row.precision)).not.toBe('0.000');
    }
  });

  describe('the >= boundary at each configured threshold — acceptance criterion 2', () => {
    for (const threshold of loadThresholds()) {
      it(`counts document_confidence exactly ${threshold} as auto (>=, not >)`, () => {
        const config = scratchConfig();
        writeResult(result({ document_confidence: threshold }), config);

        const view = buildSweepView(config, 'dev');
        expect(view.ok).toBe(true);
        if (!view.ok) return;

        const row = view.body.rows.find((r) => r.threshold === threshold);
        expect(row?.autoCount).toBe(1);
        expect(row?.coverage).toBeGreaterThan(0);
      });
    }

    it('drops the document from the very next threshold above its confidence', () => {
      const thresholds = loadThresholds();
      const [first, second] = thresholds;
      expect(first).toBeDefined();
      expect(second).toBeDefined();

      const config = scratchConfig();
      // Just under the second threshold, so it clears the first but not the second.
      writeResult(result({ document_confidence: (first! + second!) / 2 }), config);

      const view = buildSweepView(config, 'dev');
      expect(view.ok).toBe(true);
      if (!view.ok) return;

      expect(view.body.rows.find((r) => r.threshold === first)?.autoCount).toBe(1);
      expect(view.body.rows.find((r) => r.threshold === second)?.autoCount).toBe(0);
    });
  });
});

describe('against the real corpus — acceptance criterion 1', () => {
  it('agrees with sweep() exactly, to three decimals, for every row', () => {
    const config = resolveConfig();
    const labels = readLabels();
    const results = readAllResults(config);
    const expected = sweep({ labels, results, split: 'dev' });

    const view = buildSweepView(config, 'dev');
    expect(view.ok).toBe(true);
    if (!view.ok) return;

    expect(view.body.rows).toHaveLength(expected.length);
    view.body.rows.forEach((row, i) => {
      const want = expected[i]!;
      expect(row.threshold).toBe(want.threshold);
      expect(row.coverage.toFixed(3)).toBe(want.coverage.toFixed(3));
      expect(formatSweepPrecision(row.precision)).toBe(formatSweepPrecision(want.precision));
      expect(row.wrongDeadlines).toBe(want.wrongDeadlines);
      expect(row.documents).toBe(want.documents);
    });
  });
});

describe('GET /api/eval/sweep — HTTP wiring', () => {
  it('400s an unreachable split', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, scratchConfig());
    try {
      const response = await fetch(`${handle.url}/api/eval/sweep?split=test`);
      expect(response.status).toBe(400);
    } finally {
      await closeHandle(handle);
    }
  });

  it('200s with a banner and five rows', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, scratchConfig());
    try {
      const response = await fetch(`${handle.url}/api/eval/sweep?split=dev`);
      expect(response.status).toBe(200);
      const body = (await response.json()) as { banner: string; rows: unknown[] };
      expect(typeof body.banner).toBe('string');
      expect(body.rows).toHaveLength(loadThresholds().length);
    } finally {
      await closeHandle(handle);
    }
  });
});

describe('static index.html — the banner precedes the table in DOM order, same rule as issue 06', () => {
  it('places #sweep-banner before #sweep-table in raw document order', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const html = await (await fetch(handle.url + '/')).text();
      const bannerIndex = html.indexOf('id="sweep-banner"');
      const tableIndex = html.indexOf('id="sweep-table"');
      expect(bannerIndex).toBeGreaterThan(-1);
      expect(tableIndex).toBeGreaterThan(-1);
      expect(bannerIndex).toBeLessThan(tableIndex);
    } finally {
      await closeHandle(handle);
    }
  });
});
