import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { DEV_SHARE, assignSplit, buildSplits, splitBucket, splitKeyFor } from './split.ts';

/**
 * F1 spec rule 3 and acceptance criteria 2 and 3.
 *
 * The split is assigned before any label exists, from the document id alone, so
 * that nobody — human or agent — can move a document to flatter ground once its
 * number is known.
 */

const SYNTHETIC_IDS = Array.from({ length: 200 }, (_, i) => `syn-1-${String(i).padStart(3, '0')}`);

describe('split assignment', () => {
  it('is a pure function of the doc_id', () => {
    for (const id of SYNTHETIC_IDS.slice(0, 20)) {
      expect(assignSplit(id)).toBe(assignSplit(id));
    }
  });

  it('reads the whole sha256 digest as a big-endian integer mod 100', () => {
    const id = 'syn-1-000';
    const digest = createHash('sha256').update(id, 'utf8').digest();
    let expected = 0;
    for (const byte of digest) expected = (expected * 256 + byte) % 100;
    expect(splitBucket(id)).toBe(expected);
    expect(splitBucket(id)).toBeGreaterThanOrEqual(0);
    expect(splitBucket(id)).toBeLessThan(100);
  });

  it('sends buckets below 60 to dev and the rest to test', () => {
    for (const id of SYNTHETIC_IDS) {
      expect(assignSplit(id)).toBe(splitBucket(splitKeyFor(id)) < DEV_SHARE ? 'dev' : 'test');
    }
  });

  // Acceptance criterion 3.
  it('lands the test-split ratio between 0.35 and 0.45 over 200 doc_ids', () => {
    const testCount = SYNTHETIC_IDS.filter((id) => assignSplit(id) === 'test').length;
    const ratio = testCount / SYNTHETIC_IDS.length;
    expect(ratio).toBeGreaterThanOrEqual(0.35);
    expect(ratio).toBeLessThanOrEqual(0.45);
  });

  it('never leaves a document unassigned', () => {
    for (const id of SYNTHETIC_IDS) expect(['dev', 'test']).toContain(assignSplit(id));
  });
});

// Acceptance criterion 2: `assign:splits` run twice leaves the file byte-identical.
describe('splits.json', () => {
  it('serialises identically regardless of the input order', () => {
    const forwards = JSON.stringify(buildSplits(SYNTHETIC_IDS), null, 2);
    const backwards = JSON.stringify(buildSplits([...SYNTHETIC_IDS].reverse()), null, 2);
    expect(forwards).toBe(backwards);
  });

  it('counts agree with the assignments it records', () => {
    const splits = buildSplits(SYNTHETIC_IDS);
    const entries = Object.entries(splits.assignments);
    expect(entries).toHaveLength(SYNTHETIC_IDS.length);
    expect(entries.filter(([, s]) => s === 'dev')).toHaveLength(splits.counts.dev);
    expect(entries.filter(([, s]) => s === 'test')).toHaveLength(splits.counts.test);
  });

  it('records the algorithm it used, so a future reader can reproduce it', () => {
    expect(buildSplits(['a']).algorithm).toContain('sha256');
    expect(buildSplits(['a']).dev_share).toBe(DEV_SHARE);
  });
});
