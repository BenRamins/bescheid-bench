import { beforeAll, describe, expect, it } from 'vitest';
import {
  bestValueMatch,
  characterMatch,
  editDistance,
  runCapabilityProbe,
  type GroundTruthValues,
  type ProbeResult,
} from './probe.ts';

/**
 * F2.S2.T3 — the capability probe, enabled by F3.S1.T4.
 */

describe('probe scoring', () => {
  it('measures edit distance', () => {
    expect(editDistance('Finanzamt', 'Finanzamt')).toBe(0);
    expect(editDistance('Finanzamt', 'Flnanzarnt')).toBe(3);
    expect(editDistance('', 'abc')).toBe(3);
  });

  it('scores a perfect read as 1 and a lost page as 0', () => {
    expect(characterMatch('Bescheiddatum: 10.03.2026', 'Bescheiddatum:  10.03.2026 ')).toBe(1);
    expect(characterMatch('Bescheiddatum: 10.03.2026', '')).toBe(0);
  });

  it('scores a partially damaged read between the two', () => {
    const score = characterMatch(
      'Finanzamt Köln-Süd Aktenzeichen: 143/271/50815',
      'Flnanzamt K0ln-Sud Aktenzelchen: 143/27l/508l5',
    );
    expect(score).toBeGreaterThan(0.5);
    expect(score).toBeLessThan(1);
  });

  it('finds a surviving value anywhere on the page', () => {
    const page = 'Kopfzeile\nFinanzamt München\nAktenzeichen: 143/271/50815\nweiterer Text';
    expect(bestValueMatch('143/271/50815', page)).toBe(1);
    expect(bestValueMatch('Finanzamt München', page)).toBe(1);
  });

  it('scores a value the stamp destroyed near zero, whatever the rest of the page did', () => {
    // A long, otherwise-perfect page whose letterhead is gone.
    const page = 'Bescheiddatum: 23.04.2025 '.repeat(20);
    expect(bestValueMatch('Finanzamt München', page)).toBeLessThan(0.4);
    expect(characterMatch('Finanzamt München', page)).toBe(0);
  });

  it('reports both gaps and counts held documents', async () => {
    const values = (docId: string): GroundTruthValues => ({
      issuing_authority: 'Finanzamt München',
      aktenzeichen: '068/297/43699',
      bescheid_date: docId.length > 0 ? '23.04.2025' : '',
    });

    const result = await runCapabilityProbe(
      {
        ocrText: async (docId) =>
          docId.endsWith('-degraded')
            ? 'Aktenzeichen: 068/297/43699'
            : 'Finanzamt München Aktenzeichen: 068/297/43699 Bescheiddatum: 23.04.2025',
        gateDecision: async (docId) => (docId.endsWith('-degraded') ? 'needs_review' : 'auto'),
      },
      { count: 2, seed: 1, values },
    );

    expect(result.clean.documents).toBe(2);
    expect(result.degraded.documents).toBe(2);
    expect(result.clean.meanFieldMatch).toBe(1);
    expect(result.degraded.meanFieldMatch).toBeLessThan(1);
    expect(result.gapPoints).toBeGreaterThan(0);
    expect(result.pageGapPoints).toBeGreaterThan(0);
    expect(result.degradedNeedingReview).toBe(2);
  });
});

// Enabled by F3.S1.T4. This is what replaces the human OCR spike: it answers,
// against the real corpus, whether damaging a document costs anything the
// pipeline can measure and whether the gate notices.
describe('capability probe against the real pipeline', () => {
  let result: ProbeResult;

  beforeAll(async () => {
    const { probeInputsFromPipeline } = await import('./probe-wiring.ts');
    result = await runCapabilityProbe(await probeInputsFromPipeline());
    await (await import('../ocr/local.ts')).shutdownOcr();
    process.stdout.write(
      `\n[probe] ground-truth field match — clean ${result.clean.meanFieldMatch.toFixed(4)}, ` +
        `degraded ${result.degraded.meanFieldMatch.toFixed(4)}, gap ${result.gapPoints.toFixed(2)} points\n` +
        `[probe] whole-page match — clean ${result.clean.meanPageMatch.toFixed(4)}, ` +
        `degraded ${result.degraded.meanPageMatch.toFixed(4)}, gap ${result.pageGapPoints.toFixed(2)} points\n` +
        `[probe] degraded documents held for review: ${result.degradedNeedingReview}/${result.degraded.documents}\n`,
    );
  });

  it('costs the degraded tier at least 5 points of character-level match', () => {
    expect(result.clean.meanFieldMatch).toBeGreaterThan(result.degraded.meanFieldMatch);
    expect(result.gapPoints).toBeGreaterThanOrEqual(5);
  });

  it('sends at least one degraded document to needs_review', () => {
    expect(result.degradedNeedingReview).toBeGreaterThanOrEqual(1);
  });

  it('reads the clean tier perfectly, so the gap measures damage and not noise', () => {
    expect(result.clean.meanFieldMatch).toBe(1);
    expect(result.clean.meanPageMatch).toBe(1);
  });

  it('also reports the whole-page gap, which is the weaker of the two numbers', () => {
    // Recorded rather than asserted against the 5-point bar: damage concentrated
    // in a ~40-character letterhead is diluted across 1000 characters of body
    // prose. Measured at 4.71 points on this corpus.
    expect(result.pageGapPoints).toBeGreaterThan(0);
    expect(result.pageGapPoints).toBeLessThan(result.gapPoints);
  });
});
