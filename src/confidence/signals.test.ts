import { readFileSync, readdirSync, statSync } from 'node:fs';
import { rulesScoreOnly } from './signals.ts';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { COMBINATION_RULE, combineSignals } from './combine.ts';
import {
  computeSignals,
  lowestSignalPhrase,
  lowestSignals,
  ocrSignal,
  rulesSignal,
  schemaSignal,
  SIGNAL_NAMES,
  SignalsSchema,
  type Signals,
} from './signals.ts';
import { confidenceConfig } from './config.ts';
import { gate } from '../gate/gate.ts';
import type { Check } from '../rules/checks.ts';
import type { ExtractedFields } from '../contracts/fields.ts';
import { repoRoot } from '../meta/env.ts';

/**
 * F7 spec rules 4, 5 and 6, and acceptance criteria 2, 3 and 4.
 */

const config = confidenceConfig();

function fields(confidences: [number, number, number]): ExtractedFields {
  const make = (confidence: number) => ({
    value: 'x',
    confidence,
    source_span: { start: 0, end: 1 },
  });
  return {
    issuing_authority: make(confidences[0]),
    aktenzeichen: make(confidences[1]),
    bescheid_date: make(confidences[2]),
  };
}

const check = (
  name: string,
  passed: boolean,
  severity: 'hard' | 'soft' | 'informational' = 'hard',
): Check => ({
  name,
  passed,
  reason: `${name} ${passed ? 'passed' : 'failed'}`,
  severity,
});

describe('the three signals are computed independently', () => {
  it('reads the OCR signal from the adapter alone', () => {
    expect(ocrSignal(0.98, false)).toBeCloseTo(0.98);
    expect(ocrSignal(0.98, true)).toBe(0);
    expect(ocrSignal(Number.NaN, false)).toBe(0);
    expect(ocrSignal(5, false)).toBe(1);
  });

  it('reads the schema signal from the extracted fields alone', () => {
    expect(schemaSignal(fields([1, 1, 1]), false)).toBe(1);
    expect(schemaSignal(fields([0.9, 0.6, 0.9]), false)).toBeCloseTo(0.8);
    expect(schemaSignal(null, false)).toBe(0);
  });

  it('discounts the schema signal when a repair retry was needed', () => {
    expect(schemaSignal(fields([1, 1, 1]), true)).toBeCloseTo(config.repair_penalty);
  });

  it('reads the rules signal from checks[] alone', () => {
    expect(rulesSignal([check('a', true), check('b', true)])).toBe(1);
    expect(rulesSignal([])).toBe(0);
  });

  it('caps the rules signal when a hard check fails', () => {
    // Five of six passing would otherwise score 0.83 and clear a 0.85 gate.
    const checks = [
      check('a', true),
      check('b', true),
      check('c', true),
      check('d', true),
      check('e', true),
      check('f', false),
    ];
    expect(rulesSignal(checks)).toBeLessThanOrEqual(config.hard_failure_ceiling);
  });

  it('does not cap for a soft failure', () => {
    const checks = [check('a', true), check('b', false, 'soft')];
    expect(rulesSignal(checks)).toBeCloseTo(0.5);
  });

  // N3 (AMT-52): an informational check must not move the ratio, whichever
  // way it goes — it is excluded from both the numerator and the denominator.
  it('excludes an informational check from the ratio, whichever way it goes', () => {
    const failing = [check('a', true), check('b', false, 'informational')];
    expect(rulesSignal(failing)).toBe(1);

    const passing = [check('a', true), check('b', true, 'informational')];
    expect(rulesSignal(passing)).toBe(1);
  });

  it('does not let an informational failure escape the hard-failure cap', () => {
    const checks = [check('a', true), check('b', false, 'hard'), check('c', false, 'informational')];
    expect(rulesSignal(checks)).toBeLessThanOrEqual(config.hard_failure_ceiling);
  });
});

// Acceptance criterion 2.
describe('a document with clean OCR and a failed format check', () => {
  const signals = computeSignals({
    ocrConfidence: 0.98,
    ocrFailed: false,
    fields: fields([0.98, 0.98, 0.98]),
    repaired: false,
    checks: [
      check('fields_extracted', true),
      check('authority_known', true),
      check('aktenzeichen_format', false),
      check('bescheid_date_plausible', true),
      check('deadline_resolved', true),
    ],
  });

  it('shows a high ocr signal and a low rules signal', () => {
    expect(signals.ocr).toBeGreaterThan(0.9);
    expect(signals.schema).toBeGreaterThan(0.9);
    expect(signals.rules.value).toBeLessThanOrEqual(config.hard_failure_ceiling);
  });

  it('names rules as the signal holding it back', () => {
    expect(lowestSignals(signals).names).toEqual(['rules']);
  });

  it('is not rescued by the two good signals', () => {
    // The mean would be about 0.75 and would clear a 0.7 gate. The minimum does not.
    const mean = ((signals.ocr ?? 0) + signals.schema + signals.rules.value) / 3;
    expect(mean).toBeGreaterThan(combineSignals(signals));
    expect(combineSignals(signals)).toBe(signals.rules.value);
  });
});

// AMT-64 / BL-C8: `lowestSignal` used to break ties by object key order — the
// first key in `Object.entries(signals)` won, silently, and a hand-edited or
// re-serialised result file with different key order could change which
// layer got blamed. `lowestSignals` names every tied signal instead, always
// in `SIGNAL_NAMES` order regardless of the input object's own key order.
describe('lowestSignals — every tied signal is named, in canonical order', () => {
  it('SIGNAL_NAMES matches the schema keys exactly, as a set', () => {
    // Guards against a fourth signal being added to SignalsSchema without
    // SIGNAL_NAMES (and therefore the tie-listing order) being updated too.
    expect(new Set(SIGNAL_NAMES)).toEqual(new Set(SignalsSchema.keyof().options));
  });

  it('names exactly one signal when nothing is tied', () => {
    const lowest = lowestSignals({ ocr: 0.9, schema: 0.5, rules: rulesScoreOnly(0.7) });
    expect(lowest.names).toEqual(['schema']);
    expect(lowest.value).toBeCloseTo(0.5);
  });

  it('names both signals on a two-way tie, in SIGNAL_NAMES order', () => {
    const lowest = lowestSignals({ ocr: 0.3, schema: 0.95, rules: rulesScoreOnly(0.3) });
    expect(lowest.names).toEqual(['ocr', 'rules']);
    expect(lowest.value).toBeCloseTo(0.3);
  });

  it('names all three signals on a three-way tie, in SIGNAL_NAMES order', () => {
    const lowest = lowestSignals({ ocr: 0.3, schema: 0.3, rules: rulesScoreOnly(0.3) });
    expect(lowest.names).toEqual(['ocr', 'schema', 'rules']);
  });

  it('the regression this fixes: is unaffected by the signals object\'s own key insertion order', () => {
    const reordered = JSON.parse('{"rules":0.30,"schema":0.95,"ocr":0.30}') as Signals;
    expect(lowestSignals(reordered)).toEqual(lowestSignals({ ocr: 0.3, schema: 0.95, rules: rulesScoreOnly(0.3) }));
    expect(lowestSignals(reordered).names).toEqual(['ocr', 'rules']);
  });

  it('phrases a single lowest signal in the singular', () => {
    const phrase = lowestSignalPhrase(lowestSignals({ ocr: 0.9, schema: 0.5, rules: rulesScoreOnly(0.7) }));
    expect(phrase).toBe('lowest signal schema at 0.50');
  });

  it('phrases a two-way tie in the plural, joined with "and"', () => {
    const phrase = lowestSignalPhrase(lowestSignals({ ocr: 0.3, schema: 0.95, rules: rulesScoreOnly(0.3) }));
    expect(phrase).toBe('lowest signals ocr and rules at 0.30');
  });

  it('phrases a three-way tie with a comma before the final "and"', () => {
    const phrase = lowestSignalPhrase(lowestSignals({ ocr: 0.3, schema: 0.3, rules: rulesScoreOnly(0.3) }));
    expect(phrase).toBe('lowest signals ocr, schema and rules at 0.30');
  });
});

// F7 spec rule 4 and acceptance criterion 4.
describe('combination by minimum', () => {
  it('takes the minimum, never the mean', () => {
    expect(combineSignals({ ocr: 1, schema: 1, rules: rulesScoreOnly(0.2) })).toBeCloseTo(0.2);
    expect(combineSignals({ ocr: 0.3, schema: 1, rules: rulesScoreOnly(1) })).toBeCloseTo(0.3);
    expect(combineSignals({ ocr: 0, schema: 0, rules: rulesScoreOnly(0) })).toBe(0);
    expect(COMBINATION_RULE).toContain('minimum');
  });

  it('is assigned in exactly one file across the whole source tree', () => {
    // The mechanical form of this is F7.S2.T2's grep; asserting it here means a
    // second assignment site breaks the suite, not just the checklist.
    const sources = collectSources(join(repoRoot, 'src'));
    const offenders = sources.filter(
      (path) =>
        !path.endsWith('combine.ts') &&
        !path.endsWith('.test.ts') &&
        /document_confidence\s*=[^=]/.test(readFileSync(path, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });
});

// F7 spec rules 5 and 6.
describe('the gate', () => {
  const passing = [check('a', true), check('b', true)];
  const good = { ocr: 0.98, schema: 0.98, rules: rulesScoreOnly(1) };

  it('lets a document through above the threshold, and still says why', () => {
    const outcome = gate({
      signals: good,
      checks: passing,
      deadlineStatus: 'resolved',
      deadlineUnresolvedReason: null,
      threshold: 0.85,
    });
    expect(outcome.gate_decision).toBe('auto');
    expect(outcome.gate_reason).not.toBe('');
    expect(outcome.gate_reason).toContain('0.98');
  });

  it('holds a document below the threshold, naming the lowest signal and the failing check', () => {
    const outcome = gate({
      signals: { ocr: 0.98, schema: 0.98, rules: rulesScoreOnly(0.3) },
      checks: [check('aktenzeichen_format', false), check('b', true)],
      deadlineStatus: 'resolved',
      deadlineUnresolvedReason: null,
      threshold: 0.85,
    });
    expect(outcome.gate_decision).toBe('needs_review');
    expect(outcome.gate_reason).toContain('rules');
    expect(outcome.gate_reason).toContain('aktenzeichen_format');
  });

  // AMT-64 / BL-C8.
  it('names every tied signal in the gate reason, in canonical order', () => {
    const outcome = gate({
      signals: { ocr: 0.3, schema: 0.95, rules: rulesScoreOnly(0.3) },
      checks: passing,
      deadlineStatus: 'resolved',
      deadlineUnresolvedReason: null,
      threshold: 0.85,
    });
    expect(outcome.gate_decision).toBe('needs_review');
    expect(outcome.gate_reason).toContain('lowest signals ocr and rules at 0.30');
  });

  it('still reads "lowest signal" in the singular when nothing is tied', () => {
    const outcome = gate({
      signals: { ocr: 0.98, schema: 0.98, rules: rulesScoreOnly(0.3) },
      checks: passing,
      deadlineStatus: 'resolved',
      deadlineUnresolvedReason: null,
      threshold: 0.85,
    });
    expect(outcome.gate_decision).toBe('needs_review');
    expect(outcome.gate_reason).toContain('lowest signal rules at 0.30');
  });

  it('holds an unresolved deadline regardless of how good the signals are', () => {
    const outcome = gate({
      signals: { ocr: 1, schema: 1, rules: rulesScoreOnly(1) },
      checks: passing,
      deadlineStatus: 'unresolved',
      deadlineUnresolvedReason: 'the authority is not in the registry',
      threshold: 0.01,
    });
    expect(outcome.gate_decision).toBe('needs_review');
    expect(outcome.gate_reason).toContain('deadline unresolved');
    expect(outcome.gate_reason).toContain('not in the registry');
    expect(outcome.document_confidence).toBe(1);
  });

  it('never returns an empty gate_reason on any path', () => {
    for (const status of ['resolved', 'unresolved'] as const) {
      for (const threshold of [0.01, 0.85, 0.99]) {
        const outcome = gate({
          signals: good,
          checks: passing,
          deadlineStatus: status,
          deadlineUnresolvedReason: status === 'unresolved' ? 'because' : null,
          threshold,
        });
        expect(outcome.gate_reason.trim()).not.toBe('');
        expect(outcome.gate_reason.trim().endsWith(':')).toBe(false);
      }
    }
  });

  it('treats the threshold as strictly-below, as the spec words it', () => {
    const exactly = gate({
      signals: { ocr: 0.85, schema: 1, rules: rulesScoreOnly(1) },
      checks: passing,
      deadlineStatus: 'resolved',
      deadlineUnresolvedReason: null,
      threshold: 0.85,
    });
    expect(exactly.gate_decision).toBe('auto');
  });
});

function collectSources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...collectSources(path));
    else if (path.endsWith('.ts')) out.push(path);
  }
  return out;
}
