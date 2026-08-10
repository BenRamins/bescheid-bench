import { createHash } from 'node:crypto';

/**
 * Split assignment, per F1 spec rule 3.
 *
 * `sha256(doc_id)` read as a big-endian integer, `mod 100`; below 60 → `dev`,
 * else `test`. Pure and total: the same `doc_id` always lands in the same split,
 * before any label exists, so a document can never be moved to flatter ground
 * after its number is known.
 */

export type Split = 'dev' | 'test';

export const DEV_SHARE = 60;

export function splitBucket(docId: string): number {
  const digest = createHash('sha256').update(docId, 'utf8').digest();
  // Big-endian modulo over the full 32-byte digest, one byte at a time, so the
  // whole hash contributes rather than only the bytes that fit in a JS number.
  let remainder = 0;
  for (const byte of digest) remainder = (remainder * 256 + byte) % 100;
  return remainder;
}

/**
 * The unit a split is assigned to.
 *
 * A degraded document is the *same* document as its clean parent, scanned
 * badly. Hashing its own id would scatter near-duplicates across both splits,
 * which is the leak this whole mechanism exists to prevent — so derived tiers
 * inherit their family's bucket. The function stays pure and reproducible; it
 * just names the right unit. See `golden/CONVENTIONS.md`.
 */
export function splitKeyFor(docId: string): string {
  return docId.replace(/-(?:degraded|adversarial)$/, '');
}

export function assignSplit(docId: string): Split {
  return splitBucket(splitKeyFor(docId)) < DEV_SHARE ? 'dev' : 'test';
}

export interface SplitsFile {
  algorithm: string;
  dev_share: number;
  counts: Record<Split, number>;
  assignments: Record<string, Split>;
}

/** Build the on-disk splits record. Key order is sorted so reruns are byte-identical. */
export function buildSplits(docIds: readonly string[]): SplitsFile {
  const sorted = [...docIds].sort();
  const assignments: Record<string, Split> = {};
  const counts: Record<Split, number> = { dev: 0, test: 0 };
  for (const docId of sorted) {
    const split = assignSplit(docId);
    assignments[docId] = split;
    counts[split] += 1;
  }
  return {
    algorithm: 'sha256(doc_id) big-endian mod 100; < 60 dev, else test',
    dev_share: DEV_SHARE,
    counts,
    assignments,
  };
}
