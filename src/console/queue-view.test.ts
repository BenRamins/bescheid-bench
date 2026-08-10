import { mkdtempSync, rmSync } from 'node:fs';
import { rulesScoreOnly } from '../confidence/signals.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { PipelineResult } from '../contracts/result.ts';
import { provenanceBanner } from '../eval/report.ts';
import { readAllResults, writeResult } from '../extract/results.ts';
import { buildQueue, queueSummaryLine } from '../gate/queue.ts';
import { readLabels } from '../golden/labels.ts';
import { resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { buildQueueView } from './queue-view.ts';
import { startConsole, type ConsoleHandle } from './server.ts';

/**
 * OC-08 acceptance criteria: the same held-document set and order as
 * `buildQueue` (1), a real `<table>` with a `<th>` per column (2), the full
 * untruncated `gate_reason` (3), and a summary line byte-identical to `pnpm
 * queue`'s own (5). Criterion 4 is the backlog edit — a doc change, not
 * runtime behaviour, so nothing here asserts on it.
 */

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchConfig(): ResolvedConfig {
  const dir = mkdtempSync(join(tmpdir(), 'queue-view-'));
  scratch.push(dir);
  return { ...resolveConfig(), dataDir: dir };
}

async function closeHandle(handle: ConsoleHandle): Promise<void> {
  handle.server.closeAllConnections();
  await new Promise<void>((done) => handle.server.close(() => done()));
}

/** A minimal, schema-valid held `PipelineResult`, so tests override just what they're testing. */
function result(overrides: Partial<PipelineResult>): PipelineResult {
  return {
    doc_id: 'syn-1-000',
    sha256: 'a'.repeat(64),
    split: 'dev',
    tier: 'clean',
    doctype: 'grundsteuer_messbetrag',
    doctype_reason: 'remedy phrase "Einspruch"',
    fields: null,
    deadline_end: null,
    deadline_status: 'resolved',
    rule_applied: 'none',
    service_assumption: 'ordinary_post',
    service_date: null,
    steps: [],
    bundesland: null,
    unresolved_reason: null,
    checks: [],
    signals: { ocr: 0.9, schema: 0.5, rules: rulesScoreOnly(0.3) },
    document_confidence: 0.3,
    gate_decision: 'needs_review',
    gate_reason: 'confidence 0.30 is below the threshold 0.85; lowest signal rules at 0.30',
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

describe('buildQueueView', () => {
  it('matches buildQueue exactly, set and worst-first order — acceptance criterion 1', () => {
    const config = scratchConfig();
    writeResult(result({ doc_id: 'b', document_confidence: 0.5, signals: { ocr: 0.5, schema: 0.9, rules: rulesScoreOnly(0.9) } }), config);
    writeResult(result({ doc_id: 'a', document_confidence: 0.1, signals: { ocr: 0.1, schema: 0.9, rules: rulesScoreOnly(0.9) } }), config);
    writeResult(result({ doc_id: 'c', gate_decision: 'auto', gate_reason: 'fine', document_confidence: 0.95 }), config);

    const view = buildQueueView(config);
    const expected = buildQueue(readAllResults(config));

    expect(view.entries.map((e) => e.docId)).toEqual(['a', 'b']);
    expect(view.entries.map((e) => e.docId)).toEqual(expected.map((e) => e.docId));
    expect(view.heldCount).toBe(expected.length);
    expect(view.totalCount).toBe(3);
  });

  it("carries the gate reason in full, past the CLI's 132-character clip — acceptance criterion 3", () => {
    const config = scratchConfig();
    const longReason =
      'confidence 0.30 is below the threshold 0.85; lowest signal rules at 0.30; failing check: ' +
      'aktenzeichen_format (does not match the expected pattern for this authority) and 3 further checks, ' +
      'each independently attributable to a specific statutory provision a caseworker would need to review';
    expect(longReason.length).toBeGreaterThan(132);
    writeResult(result({ gate_reason: longReason }), config);

    const entries = buildQueueView(config).entries;
    expect(entries[0]?.reason).toBe(longReason);
    expect(entries[0]?.reason.endsWith('…')).toBe(false);
  });

  it('drops nothing: confidence always equals the named lowest signal\'s value — backlog item A2', () => {
    const config = scratchConfig();
    writeResult(
      result({ signals: { ocr: 0.2, schema: 0.9, rules: rulesScoreOnly(0.9) }, document_confidence: 0.2 }),
      config,
    );
    const entry = buildQueueView(config).entries[0]!;
    expect(entry.signals).toEqual(['ocr']);
    expect(entry.confidence).toBeCloseTo(entry.signalValue);
  });

  it("summary is byte-identical to pnpm queue's own line — acceptance criterion 5", () => {
    const config = scratchConfig();
    writeResult(result({ doc_id: 'a' }), config);
    writeResult(result({ doc_id: 'b', gate_decision: 'auto', gate_reason: 'fine' }), config);

    const view = buildQueueView(config);
    expect(view.summary).toBe(queueSummaryLine(1, 2, config.gateThreshold));
  });

  it('sets emptyNote only when nothing is held', () => {
    const heldConfig = scratchConfig();
    writeResult(result({}), heldConfig);
    expect(buildQueueView(heldConfig).emptyNote).toBeNull();

    const emptyConfig = scratchConfig();
    writeResult(result({ gate_decision: 'auto', gate_reason: 'fine' }), emptyConfig);
    expect(buildQueueView(emptyConfig).emptyNote).toBe('nothing held — every document cleared the gate');
  });

  it('carries the provenance banner, undismissable — PRD invariant 2', () => {
    const config = scratchConfig();
    writeResult(result({}), config);
    expect(buildQueueView(config).banner).toBe(provenanceBanner(readLabels()));
  });
});

describe('GET /api/queue — HTTP wiring', () => {
  it('200s with the queue shape', async () => {
    const config = scratchConfig();
    writeResult(result({ doc_id: 'held-doc' }), config);
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, config);
    try {
      const response = await fetch(`${handle.url}/api/queue`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');

      const body = (await response.json()) as { entries: Array<{ docId: string }>; summary: string };
      expect(body.entries.map((e) => e.docId)).toEqual(['held-doc']);
      expect(body.summary).toMatch(/^1 of 1 documents held at threshold/);
    } finally {
      await closeHandle(handle);
    }
  });
});

describe('static index.html — the queue table has a <th> per column', () => {
  it('serves #queue-table with one header cell for every column — acceptance criterion 2', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const html = await (await fetch(handle.url + '/')).text();
      const tableIndex = html.indexOf('id="queue-table"');
      expect(tableIndex).toBeGreaterThan(-1);
      const theadEnd = html.indexOf('</thead>', tableIndex);
      expect(theadEnd).toBeGreaterThan(tableIndex);
      const headerSection = html.slice(tableIndex, theadEnd);
      expect((headerSection.match(/<th\b/g) ?? []).length).toBe(4);
    } finally {
      await closeHandle(handle);
    }
  });
});
