import { afterEach, describe, expect, it, vi } from 'vitest';
import { rulesScoreOnly } from '../confidence/signals.ts';
import { buildQueue, formatQueueLine } from './queue.ts';
import { readAllResults } from '../extract/results.ts';
import type { PipelineResult } from '../contracts/result.ts';
import { oneLine } from '../meta/cli.ts';
import { toAscii } from '../meta/output-encoding.ts';

/** F7.S3 — held documents listed with attributable reasons. */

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
    deadline_status: 'unresolved',
    rule_applied: 'none',
    service_assumption: 'ordinary_post',
    service_date: null,
    steps: [],
    bundesland: null,
    unresolved_reason: 'no authority',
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

describe('the queue', () => {
  it('lists only held documents', () => {
    const queue = buildQueue([
      result({ doc_id: 'held' }),
      result({ doc_id: 'passed', gate_decision: 'auto', gate_reason: 'fine' }),
    ]);
    expect(queue.map((e) => e.docId)).toEqual(['held']);
  });

  it('sorts worst first', () => {
    const queue = buildQueue([
      result({ doc_id: 'b', document_confidence: 0.5 }),
      result({ doc_id: 'a', document_confidence: 0.1 }),
      result({ doc_id: 'c', document_confidence: 0.8 }),
    ]);
    expect(queue.map((e) => e.docId)).toEqual(['a', 'b', 'c']);
  });

  it('names the signal that is holding each document back', () => {
    const queue = buildQueue([result({ signals: { ocr: 0.2, schema: 0.9, rules: rulesScoreOnly(0.9) } })]);
    expect(queue[0]!.signals).toEqual(['ocr']);
    expect(queue[0]!.signalValue).toBeCloseTo(0.2);
  });

  // AMT-64 / BL-C8.
  it('names every tied signal, not just the first by key order', () => {
    const queue = buildQueue([result({ signals: { ocr: 0.3, schema: 0.95, rules: rulesScoreOnly(0.3) } })]);
    expect(queue[0]!.signals).toEqual(['ocr', 'rules']);
  });
});

describe('formatQueueLine on a tie', () => {
  it('joins every tied signal name with "+" and keeps column alignment through a three-way tie', () => {
    const queue = buildQueue([
      result({
        doc_id: 'tied',
        signals: { ocr: 0.3, schema: 0.3, rules: rulesScoreOnly(0.3) },
        document_confidence: 0.3,
      }),
    ]);
    const entry = queue[0]!;
    const line = formatQueueLine(entry);

    // The signal cell — 21 characters, one short of its 22-character budget.
    expect(line.slice(32, 54)).toBe('ocr+schema+rules=0.30'.padEnd(22));
    // R4.T2 inserted the sub-check cell between the score and the prose, so no
    // queue line can resolve to a bare signal name and a number.
    expect(line.slice(56, 90)).toBe(entry.subCheck.padEnd(34));
    // The reason column still starts at a fixed offset, just a later one.
    expect(line.slice(92)).toBe(entry.reason);
  });
});

describe('reason formatting', () => {
  it('collapses a multi-line reason onto one line', () => {
    expect(oneLine('a reason\nwith\nnewlines')).toBe('a reason with newlines');
  });

  it('never leaves a line ending in a colon or a dangling dash', () => {
    // F7.S3.T2's mechanical form is `pnpm queue | grep -c ':$'` → 0.
    expect(oneLine('failing check:')).not.toMatch(/[:\-–—]$/);
    expect(oneLine('deadline unresolved —')).not.toMatch(/[:\-–—]$/);
    expect(oneLine('x'.repeat(200) + ':')).not.toMatch(/[:\-–—]$/);
  });

  it('never produces an empty reason from a non-empty one', () => {
    expect(oneLine('deadline unresolved')).not.toBe('');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('on an ASCII-encoding run, measures the truncation limit against the rendered length — AMT-61 / BL-A1', () => {
    // Raw length is nowhere near 46, but § grows to "Par." and every ü to "ue" —
    // measuring against the raw string alone would under-truncate and let
    // guard()'s later transliteration grow the line past the caller's budget.
    vi.stubEnv('OUTPUT_ENCODING', 'ascii');
    const reason =
      'Behörde "Finanzamt München" § 355 meldet: ' + 'Vorgang außerhalb der Frist. '.repeat(3);
    const clipped = oneLine(reason, 46);

    expect(clipped.length).toBeLessThanOrEqual(46);
    expect(toAscii(clipped)).toBe(clipped); // already rendered — re-rendering is a no-op
  });

  it('still returns the original UTF-8 text, untouched, when it fits even after rendering', () => {
    vi.stubEnv('OUTPUT_ENCODING', 'ascii');
    const reason = 'Finanzamt München § 355';
    expect(oneLine(reason, 46)).toBe(reason);
  });

  it('on a UTF-8 run, never renders ASCII even for a reason long enough to need truncating', () => {
    // The regression this guards against: an unconditional rendered-length
    // fallback ASCII-mangled a long gate_reason on a UTF-8 run too, found live
    // via the operator console's `pnpm queue` child (pinned to OUTPUT_ENCODING=utf8) —
    // "Stadt Münster" came back as "Stadt Muenster" despite never being in ASCII mode.
    vi.stubEnv('OUTPUT_ENCODING', 'utf8');
    const reason =
      'Behörde "Finanzamt München" § 355 meldet: ' + 'Vorgang außerhalb der Frist. '.repeat(5);
    expect(reason.length).toBeGreaterThan(132); // the default limit, so this needs truncating either way
    const clipped = oneLine(reason);

    expect(clipped).toContain('München');
    expect(clipped).not.toContain('Par.');
  });
});

describe('against the real corpus', () => {
  const results = readAllResults();
  const queue = buildQueue(results);

  it('holds something, or the gate is not doing anything', () => {
    expect(results.length).toBeGreaterThan(0);
    expect(queue.length).toBeGreaterThan(0);
  });

  it('gives every held document a non-empty, attributable reason', () => {
    for (const entry of queue) {
      expect(entry.reason.trim()).not.toBe('');
      expect(entry.reason.trim().endsWith(':')).toBe(false);
      expect(entry.signals.length).toBeGreaterThan(0);
      for (const name of entry.signals) expect(name).toMatch(/^(ocr|schema|rules)$/);
    }
  });

  it('formats one line per held document, none ending in a colon', () => {
    const lines = queue.map(formatQueueLine);
    expect(lines).toHaveLength(queue.length);
    expect(lines.filter((line) => line.endsWith(':'))).toEqual([]);
    for (const line of lines) expect(line.trim()).not.toBe('');
  });
});
