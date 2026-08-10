import { describe, expect, it } from 'vitest';
import { readManifest } from '../corpus/manifest.ts';
import { FixtureAdapter } from '../llm/fixture.ts';
import { LlmUnavailable, type JsonSchema, type LlmAdapter, type LlmCompletion } from '../llm/types.ts';
import { resolveConfig } from '../meta/config.ts';
import { batchSummaryLines, CONSECUTIVE_FAILURE_LIMIT, processMany } from './batch.ts';

/**
 * The breaker exists because of a failure mode that costs a whole run: before
 * `LlmUnavailable` was survivable, one over-long document ended everything; once
 * it was survivable, a *dead server* meant forty documents each waiting out the
 * adapter's timeout to produce nothing. Both halves are pinned here — and the
 * second half matters more since A3.1 raised that timeout to ten minutes.
 */

const config = resolveConfig();
const manifest = readManifest();

/** Fails for the first `n` documents it is asked about, then answers normally. */
class FlakyAdapter implements LlmAdapter {
  readonly name = 'flaky';
  calls = 0;

  constructor(
    private readonly failures: number,
    private readonly inner: LlmAdapter = new FixtureAdapter(),
  ) {}

  async complete(prompt: string, schema: JsonSchema): Promise<LlmCompletion> {
    this.calls += 1;
    if (this.calls <= this.failures) {
      throw new LlmUnavailable('llama-server at http://127.0.0.1:1 could not be reached');
    }
    return this.inner.complete(prompt, schema);
  }
}

/** Documents with a text layer, so OCR never short-circuits before the model. */
function cleanRows(count: number) {
  return manifest.documents.filter((row) => row.tier === 'clean').slice(0, count);
}

describe('processMany', () => {
  it('survives a single unreachable-model document and carries on', async () => {
    const rows = cleanRows(3);
    const report = await processMany({
      config,
      manifest,
      rows,
      adapter: new FlakyAdapter(1),
    });

    expect(report.attempted).toBe(3);
    expect(report.unavailable).toBe(1);
    expect(report.written).toBe(2);
    expect(report.stoppedAfter).toBeNull();
    expect(report.skipped).toEqual([]);
  });

  it('counts an unreachable model apart from a refused answer', async () => {
    const rows = cleanRows(2);
    const report = await processMany({ config, manifest, rows, adapter: new FlakyAdapter(1) });

    // Folding these together would let a dead server read as "the model looked
    // at your documents and could not extract them".
    expect(report.unavailable).toBe(1);
    expect(report.refused).toBe(0);
  });

  it('stops once the model has been unreachable for the limit in a row', async () => {
    const rows = cleanRows(6);
    const report = await processMany({
      config,
      manifest,
      rows,
      adapter: new FlakyAdapter(rows.length),
    });

    expect(report.attempted).toBe(CONSECUTIVE_FAILURE_LIMIT);
    expect(report.stoppedAfter).toBeInstanceOf(LlmUnavailable);
    expect(report.skipped).toHaveLength(rows.length - CONSECUTIVE_FAILURE_LIMIT);
    expect(report.total).toBe(rows.length);
  });

  it('resets the count on any document that reached the model', async () => {
    // Two failures, a success, then two more: five documents, never three in a
    // row, so a run over a merely flaky server finishes.
    const rows = cleanRows(5);
    const adapter = new FlakyAdapter(2);
    const report = await processMany({ config, manifest, rows, adapter, breakerLimit: 3 });

    expect(report.attempted).toBe(5);
    expect(report.stoppedAfter).toBeNull();
  });

  it('reports every document it did not attempt', async () => {
    const rows = cleanRows(5);
    const report = await processMany({
      config,
      manifest,
      rows,
      adapter: new FlakyAdapter(99),
      breakerLimit: 2,
    });

    expect(report.skipped).toEqual(rows.slice(2).map((row) => row.doc_id));
  });
});

/** AMT-65 — the same guarantees above width 1, where completion order no longer matches dispatch order. */
describe('processMany at width 4', () => {
  it('produces the same written/held/refused/attempted totals as width 1 over the same rows', async () => {
    const rows = cleanRows(8);

    const atWidthOne = await processMany({
      config: { ...config, pipelineConcurrency: 1 },
      manifest,
      rows,
      adapter: new FixtureAdapter(),
    });
    const atWidthFour = await processMany({
      config: { ...config, pipelineConcurrency: 4 },
      manifest,
      rows,
      adapter: new FixtureAdapter(),
    });

    expect(atWidthFour.stoppedAfter).toBeNull();
    expect(atWidthFour.written).toBe(atWidthOne.written);
    expect(atWidthFour.held).toBe(atWidthOne.held);
    expect(atWidthFour.refused).toBe(atWidthOne.refused);
    expect(atWidthFour.unavailable).toBe(atWidthOne.unavailable);
    expect(atWidthFour.attempted).toBe(atWidthOne.attempted);
    expect(atWidthFour.skipped).toEqual(atWidthOne.skipped);
  });

  it('trips the breaker and skips a manifest-order suffix, with attempted bounded by the in-flight drain', async () => {
    const rows = cleanRows(10);
    const limit = 2;
    const width = 4;

    const report = await processMany({
      config: { ...config, pipelineConcurrency: width },
      manifest,
      rows,
      adapter: new FlakyAdapter(rows.length),
      breakerLimit: limit,
    });

    expect(report.stoppedAfter).toBeInstanceOf(LlmUnavailable);
    expect(report.breakerLimit).toBe(limit);
    // The trip needs at least `limit` completions; already-dispatched workers
    // beyond that still drain, so attempted can exceed it by up to width - 1.
    expect(report.attempted).toBeGreaterThanOrEqual(limit);
    expect(report.attempted).toBeLessThanOrEqual(limit + (width - 1));
    expect(report.attempted + report.skipped.length).toBe(rows.length);

    // `skipped` is always a contiguous, manifest-order suffix of `rows`.
    const expectedSkipped = rows.slice(rows.length - report.skipped.length).map((row) => row.doc_id);
    expect(report.skipped).toEqual(expectedSkipped);
  });
});

describe('batchSummaryLines', () => {
  const base = {
    written: 10,
    held: 3,
    refused: 0,
    unavailable: 0,
    attempted: 10,
    total: 10,
    stoppedAfter: null,
    skipped: [],
    breakerLimit: CONSECUTIVE_FAILURE_LIMIT,
  };

  it('says nothing about the model when the model was fine', () => {
    const lines = batchSummaryLines(base, 0.85);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('10 results, 3 held');
  });

  it('never lets a stopped run look like a complete one', () => {
    const lines = batchSummaryLines(
      {
        ...base,
        written: 4,
        unavailable: 3,
        attempted: 7,
        total: 51,
        stoppedAfter: new LlmUnavailable('server went away'),
        skipped: Array.from({ length: 44 }, (_, i) => `syn-1-${i}`),
      },
      0.85,
    );

    const all = lines.join('\n');
    expect(all).toContain('STOPPED');
    expect(all).toContain('server went away');
    expect(all).toContain('44 document(s) were not attempted');
    expect(all).toContain('7 of 51');
    expect(all).toContain('not comparable');
  });
});
