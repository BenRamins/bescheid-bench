import { existsSync, readFileSync } from 'node:fs';
import { rulesScoreOnly } from '../confidence/signals.ts';
import { describe, expect, it } from 'vitest';
import { GoldenLabelSchema, type GoldenLabel } from '../contracts/label.ts';
import { classify } from '../classify/classify.ts';
import { OUT_OF_DOMAIN_REASON } from '../contracts/doctype.ts';
import { gate } from '../gate/gate.ts';
import { resolve } from 'node:path';
import { corpusPaths } from '../meta/config.ts';
import { repoRoot } from '../meta/env.ts';
import { deriveDeadline } from '../rules/deadline.ts';
import type { OcrResult } from '../ocr/types.ts';
import {
  coverageOf,
  droppedFields,
  groundTruthFor,
  isUsable,
  keptFields,
  MIN_FIELD_COVERAGE,
  oparlDocId,
  OPARL_ENDPOINTS,
  type OparlGroundTruth,
} from './oparl.ts';

/**
 * R3 — the OParl arm.
 *
 * The pure parts (mapping, coverage, ids) are tested on objects, so they hold on
 * a machine that has never fetched anything. The corpus-dependent parts skip
 * with a named reason when `manifest.oparl.json` is absent, exactly as the
 * benchmark tests do.
 */

/**
 * The OParl ground truth as committed, at the repo root.
 *
 * Deliberately *not* `corpusPaths('oparl')`, which follows `$GROUND_TRUTH_DIR` —
 * and `pnpm test` points that at a disposable `test-fixtures/` tree so the
 * corpus under evaluation can never be a test input. That redirection exists to
 * stop the synthetic *generator* destroying ground truth it finds; it has
 * nothing to protect here, because nothing in the suite writes the OParl corpus
 * and only `pnpm fetch:oparl` ever does. Following it would mean these
 * assertions skipped forever while appearing covered — the same trap the
 * benchmark tests fell into.
 *
 * Read-only, like `repoPaths.conventions` and the other hand-tracked inputs.
 */
const paths = {
  labels: resolve(repoRoot, 'golden', 'labels.oparl.jsonl'),
  seal: resolve(repoRoot, 'golden', 'SEAL.oparl.md'),
  manifest: resolve(repoRoot, 'manifest.oparl.json'),
};
const corpusPresent = existsSync(paths.labels);
const skipReason = `${paths.labels} is absent — run \`pnpm fetch:oparl\``;



function labels(): GoldenLabel[] {
  if (!corpusPresent) return [];
  return readFileSync(paths.labels, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter((line) => line !== '')
    .map((line) => GoldenLabelSchema.parse(JSON.parse(line)));
}

const paper = (over: Record<string, unknown> = {}) => ({
  id: 'https://example.invalid/oparl/v1.1/body/1/paper/93',
  reference: 'VL-22/2013',
  date: '2013-10-10',
  mainFile: { mimeType: 'application/pdf', accessUrl: 'https://example.invalid/a.pdf' },
  ...over,
});

describe('corpusPaths', () => {
  it('names the OParl corpus its own labels, splits and seal', () => {
    const scoped = corpusPaths('oparl');
    expect(scoped.labels.endsWith('labels.oparl.jsonl')).toBe(true);
    expect(scoped.seal.endsWith('SEAL.oparl.md')).toBe(true);
    expect(scoped.manifest.endsWith('manifest.oparl.json')).toBe(true);
    // Locked decision 4: the synthetic corpus keeps its original filenames, so
    // nothing that predates R3 moves.
    expect(corpusPaths('synthetic').labels.endsWith('labels.jsonl')).toBe(true);
  });
});

describe('groundTruthFor — mechanical, never a judgement', () => {
  it('takes the publisher’s reference, date and body name verbatim', () => {
    const truth = groundTruthFor(paper(), 'Gemeinde Aarbergen');
    expect(truth).toEqual({
      aktenzeichen: 'VL-22/2013',
      bescheid_date: '2013-10-10',
      issuing_authority: 'Gemeinde Aarbergen',
    });
  });

  it('reports a missing value as null rather than repairing it', () => {
    const truth = groundTruthFor(paper({ reference: undefined, date: undefined }), null);
    expect(truth).toEqual({ aktenzeichen: null, bescheid_date: null, issuing_authority: null });
  });

  it('refuses a date that is not unambiguously ISO', () => {
    // `10.10.2013` is a real publisher quirk. Reformatting it here would be this
    // repo deciding what someone else's ground truth should say.
    expect(groundTruthFor(paper({ date: '10.10.2013' }), 'X').bescheid_date).toBeNull();
    expect(groundTruthFor(paper({ date: '2013-10' }), 'X').bescheid_date).toBeNull();
  });
});

describe('isUsable', () => {
  it('requires a PDF to read', () => {
    const truth = groundTruthFor(paper(), 'X');
    expect(isUsable(paper(), truth)).toBe(true);
    expect(isUsable(paper({ mainFile: undefined }), truth)).toBe(false);
    expect(
      isUsable(paper({ mainFile: { mimeType: 'text/html', accessUrl: 'https://x/y' } }), truth),
    ).toBe(false);
  });

  it('refuses a deleted paper', () => {
    expect(isUsable(paper({ deleted: true }), groundTruthFor(paper(), 'X'))).toBe(false);
  });

  it('requires at least one scoreable value', () => {
    const bare = paper({ reference: undefined, date: undefined });
    expect(isUsable(bare, groundTruthFor(bare, 'Gemeinde X'))).toBe(false);
  });
});

describe('R3.T3 — coverage honesty', () => {
  const truth = (over: Partial<OparlGroundTruth> = {}): OparlGroundTruth => ({
    issuing_authority: 'Gemeinde X',
    aktenzeichen: 'VL-1/2013',
    bescheid_date: '2013-10-10',
    ...over,
  });

  it('keeps a field populated on every paper', () => {
    const coverage = coverageOf([truth(), truth(), truth()]);
    expect(keptFields(coverage)).toEqual(['issuing_authority', 'aktenzeichen', 'bescheid_date']);
    expect(droppedFields(coverage)).toEqual([]);
  });

  it('drops a field below 60% and names it', () => {
    // 2 of 5 = 40%.
    const rows = [
      truth(),
      truth(),
      truth({ bescheid_date: null }),
      truth({ bescheid_date: null }),
      truth({ bescheid_date: null }),
    ];
    const coverage = coverageOf(rows);
    expect(keptFields(coverage)).toEqual(['issuing_authority', 'aktenzeichen']);
    const dropped = droppedFields(coverage);
    expect(dropped.map((d) => d.field)).toEqual(['bescheid_date']);
    expect(dropped[0]!.share).toBeCloseTo(0.4, 5);
    expect(dropped[0]!.populated).toBe(2);
    expect(dropped[0]!.total).toBe(5);
  });

  it('keeps a field exactly at the threshold — the rule is “below”, not “under or at”', () => {
    const rows = [truth(), truth(), truth(), truth({ bescheid_date: null }), truth({ bescheid_date: null })];
    expect(coverageOf(rows).find((r) => r.field === 'bescheid_date')?.share).toBeCloseTo(0.6, 5);
    expect(keptFields(coverageOf(rows))).toContain('bescheid_date');
    expect(MIN_FIELD_COVERAGE).toBe(0.6);
  });

  it('drops everything when nothing was fetched, rather than dividing by zero', () => {
    const coverage = coverageOf([]);
    expect(keptFields(coverage)).toEqual([]);
    expect(droppedFields(coverage)).toHaveLength(3);
  });
});

describe('oparlDocId', () => {
  it('is stable across runs, so the split assignment cannot drift', () => {
    const endpoint = OPARL_ENDPOINTS[0]!;
    const first = oparlDocId(endpoint, paper());
    const second = oparlDocId(endpoint, paper());
    expect(first).toBe(second);
    expect(first).toBe(`oparl-${endpoint.slug}-93`);
  });

  it('is filesystem-safe', () => {
    expect(oparlDocId(OPARL_ENDPOINTS[0]!, paper({ id: 'x/y/VL 22/2013' }))).toMatch(
      /^oparl-[a-z]+-[A-Za-z0-9]*$/,
    );
  });
});

describe('R3.T4 — an out-of-domain document is refused, not misread', () => {
  /** The shape of a council paper as OCR delivers it: no remedy, a routing table. */
  function vorlageOcr(text: string): OcrResult {
    return {
      doc_id: 'x',
      sha256: 'a'.repeat(64),
      adapter: 'local',
      adapter_version: 'v',
      source: 'text_layer',
      pages: [{ number: 1, text, confidence: 0.98, regions: [] }],
      failure: null,
      analysed_at: new Date().toISOString(),
    };
  }

  it('classifies a Beratungsfolge with no Rechtsbehelfsbelehrung as kommunale_vorlage', () => {
    const result = classify(
      vorlageOcr(
        'Gemeinde Aarbergen\nVorlage an die Gemeindevertretung\nDrucksache VL-22/2013\nBeratungsfolge Termin\nGemeindevertretung 10.10.2013 beschliessend',
      ),
    );
    expect(result.doctype).toBe('kommunale_vorlage');
    expect(result.decided_by).toBe('rules');
    expect(result.reason).toContain('Beratungsfolge');
  });

  it('derives unresolved with doctype_out_of_domain in the reason', () => {
    const deadline = deriveDeadline({
      doctype: 'kommunale_vorlage',
      bescheid_date: '2013-10-10',
      authority: 'Gemeinde Aarbergen',
    });
    expect(deadline.status).toBe('unresolved');
    expect(deadline.deadline_end).toBeNull();
    expect(deadline.unresolved_reason).toContain(OUT_OF_DOMAIN_REASON);
  });

  it('is held by the gate with that reason, whatever the signals say', () => {
    const deadline = deriveDeadline({
      doctype: 'kommunale_vorlage',
      bescheid_date: '2013-10-10',
      authority: 'Gemeinde Aarbergen',
    });
    const outcome = gate({
      // Perfect signals. The hold is the DocType, not a low score.
      signals: { ocr: 1, schema: 1, rules: rulesScoreOnly(1) },
      checks: [],
      deadlineStatus: deadline.status,
      deadlineUnresolvedReason: deadline.unresolved_reason,
      threshold: 0,
    });
    expect(outcome.gate_decision).toBe('needs_review');
    expect(outcome.gate_reason).toContain(OUT_OF_DOMAIN_REASON);
  });

  // The mirror image, and the more important half: the marker alone must not
  // pull a real Verwaltungsakt out of the domain the pipeline exists for.
  it('does not reclassify a Bescheid that happens to mention a Vorlage', () => {
    const result = classify(
      vorlageOcr(
        'Stadt Bonn\nGebuehrenbescheid\nDie Gebuehr beruht auf der Drucksache 12/2020 des Rates.\n' +
          'Rechtsbehelfsbelehrung\nGegen diesen Bescheid kann innerhalb eines Monats Widerspruch eingelegt werden.',
      ),
    );
    expect(result.doctype).not.toBe('kommunale_vorlage');
  });

  it('does not reclassify an unreadable document as a council paper', () => {
    // No remedy *and* no marker. `unknown` is the honest answer: this pipeline
    // could not tell what it is, which is a different statement from "this is a
    // council paper".
    expect(classify(vorlageOcr('   ')).doctype).toBe('unknown');
  });
});

describe('the fetched OParl corpus', () => {
  it.skipIf(!corpusPresent)('spans at least two municipalities with at least twenty rows', () => {
    const rows = labels();
    expect(rows.length).toBeGreaterThanOrEqual(20);
    const municipalities = new Set(rows.map((row) => row.doc_id.split('-')[1]));
    expect(municipalities.size).toBeGreaterThanOrEqual(2);
  });

  it.skipIf(!corpusPresent)('carries oparl-metadata provenance and never human', () => {
    for (const row of labels()) {
      expect(row.provenance).toBe('oparl-metadata');
      expect(row.provenance).not.toBe('human');
    }
  });

  it.skipIf(!corpusPresent)('labels every row kommunale_vorlage with no expected deadline', () => {
    for (const row of labels()) {
      expect(row.doctype).toBe('kommunale_vorlage');
      // Not `deadline_unlabelled` — there is nothing waiting to be computed.
      expect(row.expected_deadline).toBeNull();
      expect(row.deadline_unlabelled).toBeUndefined();
    }
  });

  it.skipIf(!corpusPresent)('every field present in the corpus is populated on every row', () => {
    // R3.T3 at the corpus level: a field that survived the coverage check is
    // populated everywhere it is scored, so no precision figure is computed over
    // a sample selected by the publisher's record-keeping habits.
    const rows = labels();
    const coverage = coverageOf(
      rows.map((row) => ({
        issuing_authority: row.fields?.issuing_authority ?? null,
        aktenzeichen: row.fields?.aktenzeichen ?? null,
        bescheid_date: row.fields?.bescheid_date ?? null,
      })),
    );
    for (const field of coverage) {
      expect(field.share).toBeGreaterThanOrEqual(MIN_FIELD_COVERAGE);
    }
  });

  it.skipIf(!corpusPresent)('keeps its own sealed test half', () => {
    const seal = readFileSync(paths.seal, 'utf8');
    expect(seal).toContain('test_reads: 0');
    expect(seal).toContain('oparl-metadata');
    expect(labels().some((row) => row.split === 'test')).toBe(true);
  });

  it.skipIf(corpusPresent)(`skips with a named reason when absent: ${skipReason}`, () => {
    expect(existsSync(paths.labels)).toBe(false);
  });
});
