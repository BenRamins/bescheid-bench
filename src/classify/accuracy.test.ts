import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { analyzeDocument } from '../ocr/analyze.ts';
import { shutdownOcr } from '../ocr/local.ts';
import { readManifest } from '../corpus/manifest.ts';
import { labelsById, readLabels } from '../golden/labels.ts';
import { classify } from './classify.ts';

/**
 * F4 acceptance criterion 3 and F4.S1.T3: classification accuracy against
 * synthetic ground truth on the clean tier is at least 0.90.
 *
 * The corpus is synthetic, so this measures the classifier against labels the
 * generator wrote — the harness, not a model.
 */

interface Scored {
  docId: string;
  tier: string;
  expected: string;
  actual: string;
}

const scored: Scored[] = [];

beforeAll(async () => {
  const labels = labelsById(readLabels());
  for (const row of readManifest().documents) {
    const label = labels.get(row.doc_id);
    if (label === undefined) continue;
    const { result } = await analyzeDocument(row.doc_id);
    const actual = result.failure !== null ? 'unknown' : classify(result).doctype;
    scored.push({ docId: row.doc_id, tier: row.tier, expected: label.doctype, actual });
  }
});

afterAll(async () => {
  await shutdownOcr();
});

function accuracyFor(tier: string): { accuracy: number; n: number; wrong: Scored[] } {
  const rows = scored.filter((row) => row.tier === tier);
  const wrong = rows.filter((row) => row.actual !== row.expected);
  return {
    accuracy: rows.length === 0 ? 0 : (rows.length - wrong.length) / rows.length,
    n: rows.length,
    wrong,
  };
}

describe('classification accuracy against synthetic ground truth', () => {
  it('reaches at least 0.90 on the clean tier', () => {
    const { accuracy, n, wrong } = accuracyFor('clean');
    process.stdout.write(
      `\n[accuracy] clean tier: ${(accuracy * 100).toFixed(1)}% over ${n} documents` +
        (wrong.length === 0 ? '\n' : ` — misses: ${wrong.map((w) => w.docId).join(', ')}\n`),
    );
    expect(n).toBeGreaterThan(0);
    expect(accuracy).toBeGreaterThanOrEqual(0.9);
  });

  it('reports the degraded tier too, whatever it says', () => {
    const { accuracy, n } = accuracyFor('degraded');
    process.stdout.write(
      `[accuracy] degraded tier: ${(accuracy * 100).toFixed(1)}% over ${n} documents\n`,
    );
    // Deliberately unasserted against a floor: the degraded tier's number is a
    // finding to report, not a bar to clear. Only its existence is required.
    expect(n).toBeGreaterThan(0);
  });

  it('calls every adversarial file unknown', () => {
    const { accuracy, n } = accuracyFor('adversarial');
    expect(n).toBe(3);
    expect(accuracy).toBe(1);
  });

  it('never invents a DocType for a document it could not read', () => {
    for (const row of scored) {
      if (row.expected === 'unknown') expect(row.actual).toBe('unknown');
    }
  });
});
