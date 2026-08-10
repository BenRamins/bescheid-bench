import { describe, expect, it } from 'vitest';
import {
  allowedDoctypes,
  classify,
  classifyDocument,
  classifySchema,
  CLASSIFY_SCHEMA,
} from '../classify/classify.ts';
import type { LlmAdapter } from '../llm/types.ts';
import type { OcrResult } from '../ocr/types.ts';
import type { PipelineResult } from '../contracts/result.ts';
import { resolveConfig } from '../meta/config.ts';
import {
  buildNoVorlageRun,
  isEvidenceRefusal,
  noVorlageRunId,
  NoVorlageRunSchema,
  renderNoVorlageReport,
  renderWorkedExample,
  type Margin,
} from './no-vorlage.ts';

/**
 * V2 — the out-of-domain result, measured rather than asserted.
 *
 * Two properties are pinned here, and the first matters more than it looks:
 *
 * 1. **The default is unchanged.** Every production path still sees
 *    `kommunale_vorlage`. A measurement switch that quietly altered the
 *    pipeline's own behaviour would make every other number in the repo
 *    incomparable to run 2's.
 * 2. **Disabled means disabled everywhere** — the rule branch, the
 *    constrained-decoding grammar, and the model's answer. A model talked out of
 *    an answer it was still offered measures something different from a model
 *    that never had the option.
 */

/** A one-page OcrResult from raw text; mirrors the helper in `classify.test.ts`. */
function fixture(text: string): OcrResult {
  const lines = text.split('\n');
  return {
    doc_id: 'fixture',
    sha256: 'a'.repeat(64),
    adapter: 'fixture',
    adapter_version: 'test',
    source: 'text_layer',
    pages: [
      {
        number: 1,
        text,
        confidence: 0.99,
        regions: [
          {
            kind: 'letterhead',
            text: lines.slice(0, 3).join('\n'),
            bbox: { x: 0, y: 0, width: 100, height: 10 },
            confidence: 0.99,
          },
          {
            kind: 'body',
            text: lines.slice(3).join('\n'),
            bbox: { x: 0, y: 10, width: 100, height: 80 },
            confidence: 0.99,
          },
        ],
      },
    ],
    failure: null,
    analysed_at: '2026-08-03T00:00:00.000Z',
  };
}

/** A council paper of the shape every document in the OParl corpus has. */
const VORLAGE_PAGE = [
  'Gemeinde Aarbergen',
  'Der Gemeindevorstand',
  'Drucksache 93/2025',
  'Beschlussvorlage',
  'Beratungsfolge',
  'Gemeindevertretung  12.05.2025  öffentlich',
  'Haupt- und Finanzausschuss  05.05.2025  öffentlich',
  'Beschlussvorschlag',
  'Die Gemeindevertretung beschließt die Satzung in der vorliegenden Fassung.',
].join('\n');

describe('the out-of-domain enum, on and off', () => {
  it('is on by default — run 2 behaviour, byte for byte', () => {
    const result = classify(fixture(VORLAGE_PAGE));
    expect(result.doctype).toBe('kommunale_vorlage');
    expect(result.decided_by).toBe('rules');
    expect(result.reason).toContain('Beratungsfolge');
  });

  it('refuses the same document on page evidence when it is off — V2.T1', () => {
    const result = classify(fixture(VORLAGE_PAGE), { outOfDomain: false });
    expect(result.doctype).toBe('unknown');
    // The refusal is a statement about this page, not about a missing enum
    // value: the ground given is that no remedy instruction is printed on it.
    expect(result.reason).toMatch(/no Rechtsbehelfsbelehrung/i);
    expect(result.evidence.has_rechtsbehelfsbelehrung).toBe(false);
  });

  it('removes the DocType from the grammar, not only from the rules', () => {
    expect(allowedDoctypes()).toContain('kommunale_vorlage');
    expect(allowedDoctypes({ outOfDomain: false })).not.toContain('kommunale_vorlage');

    const enums = (options: Parameters<typeof classifySchema>[0]): string[] =>
      (classifySchema(options).properties as Record<string, { enum: string[] }>).doctype!.enum;
    expect(enums({})).toContain('kommunale_vorlage');
    expect(enums({ outOfDomain: false })).not.toContain('kommunale_vorlage');
    expect(enums({ outOfDomain: false })).toContain('unknown');
  });

  it('keeps the exported constant schema at the default', () => {
    // `CLASSIFY_SCHEMA` is read by anything that predates V2; it must still
    // describe the pipeline's real behaviour rather than the experiment's.
    const doctype = (CLASSIFY_SCHEMA.properties as Record<string, { enum: readonly string[] }>)
      .doctype!;
    expect(doctype.enum).toContain('kommunale_vorlage');
  });

  it('never lets an adapter smuggle the disabled DocType back in', async () => {
    // The fixture path does not honour a JSON Schema, so the grammar alone is
    // not enough — the answer is filtered too.
    const adapter: LlmAdapter = {
      name: 'stub',
      complete: async () => ({
        value: { doctype: 'kommunale_vorlage', reason: 'it is a Vorlage' },
        mode: 'stub',
        model: 'stub',
        repaired: false,
      }),
    };
    // A page with a remedy heading that names neither remedy — the only state
    // that reaches the model at all.
    const ambiguous = fixture(
      ['Stadt Köln', 'Rathaus', 'Bescheiddatum: 01.02.2025', 'Rechtsbehelfsbelehrung', 'Siehe Anlage.'].join(
        '\n',
      ),
    );
    const result = await classifyDocument(ambiguous, adapter, { outOfDomain: false });
    expect(result.doctype).toBe('unknown');
  });

  it('still lets the model answer a permitted DocType while disabled', async () => {
    const adapter: LlmAdapter = {
      name: 'stub',
      complete: async () => ({
        value: { doctype: 'kommunal_gebuehren', reason: 'Gebührenbescheid' },
        mode: 'stub',
        model: 'stub',
        repaired: false,
      }),
    };
    const ambiguous = fixture(
      ['Stadt Köln', 'Rathaus', 'Bescheiddatum: 01.02.2025', 'Rechtsbehelfsbelehrung', 'Siehe Anlage.'].join(
        '\n',
      ),
    );
    const result = await classifyDocument(ambiguous, adapter, { outOfDomain: false });
    expect(result.doctype).toBe('kommunal_gebuehren');
  });
});

function result(overrides: Partial<PipelineResult> = {}): PipelineResult {
  return {
    doc_id: 'oparl-x-1',
    sha256: 'a'.repeat(64),
    split: 'dev',
    tier: 'clean',
    doctype: 'unknown',
    doctype_reason:
      'no Rechtsbehelfsbelehrung found: without a remedy instruction the document is not a ' +
      'Verwaltungsakt for this evaluation',
    fields: null,
    deadline_end: null,
    deadline_status: 'unresolved',
    rule_applied: 'none',
    service_assumption: 'ordinary_post',
    service_date: null,
    steps: [],
    bundesland: null,
    unresolved_reason: 'the DocType is unknown',
    checks: [],
    signals: {
      ocr: 0.98,
      schema: 0,
      rules: {
        value: 0,
        format: { value: null, checks: [], failing: [] },
        registry: { value: null, checks: [], failing: [] },
        plausibility: { value: null, checks: [], failing: [] },
        support: { value: null, checks: [], failing: [] },
        completeness: { value: 0, checks: ['fields_extracted'], failing: ['fields_extracted'] },
      },
    },
    document_confidence: 0,
    gate_decision: 'needs_review',
    gate_reason: 'deadline unresolved',
    gate_threshold: 0.85,
    provenance: {
      ocr_adapter: 'local',
      ocr_source: 'tesseract',
      ocr_confidence: 0.98,
      llm_adapter: 'llamacpp',
      llm_mode: 'not consulted',
      model: 'none',
      endpoint: null,
      prompt_version: 'extract.v2',
      repaired: false,
    },
    extracted_at: '2026-08-03T00:00:00.000Z',
    ...overrides,
  };
}

const MARGIN: Margin = {
  remedy_heading: 0,
  remedy_phrase: 0,
  bare_rechtsbehelf: 0,
  vorlage_marker: 23,
};

describe('what counts as a refusal on evidence', () => {
  it('accepts a rule-2 refusal', () => {
    expect(isEvidenceRefusal(result())).toBe(true);
  });

  it('rejects a refusal reached any other way', () => {
    expect(
      isEvidenceRefusal(
        result({ doctype_reason: 'a Rechtsbehelfsbelehrung is present but names neither remedy' }),
      ),
    ).toBe(false);
  });

  it('rejects a document that was classified at all', () => {
    // The point of the count is refusals. A `kommunale_vorlage` carrying the
    // rule-2 phrase in its reason must not be counted as one.
    expect(isEvidenceRefusal(result({ doctype: 'kommunale_vorlage' }))).toBe(false);
  });
});

describe('the run record', () => {
  const config = resolveConfig();
  const build = (results: PipelineResult[]) =>
    buildNoVorlageRun({
      corpus: 'oparl',
      split: 'all',
      ranAt: '2026-08-03T12:00:00.000Z',
      results,
      baseline: new Map([['oparl-x-1', result({ doctype: 'kommunale_vorlage' })]]),
      unprocessed: 0,
      margin: MARGIN,
      config,
    });

  it('validates against its own schema', () => {
    expect(NoVorlageRunSchema.safeParse(build([result()])).success).toBe(true);
  });

  it('records that the enum was off, rather than leaving it implied', () => {
    expect(build([result()]).out_of_domain_enabled).toBe(false);
  });

  it('counts refusals and misclassifications separately', () => {
    const run = build([
      result(),
      result({ doc_id: 'oparl-x-2', doctype: 'kommunal_gebuehren', doctype_reason: 'remedy phrase "Widerspruch"' }),
    ]);
    expect(run.counts.unknown_on_evidence).toBe(1);
    expect(run.counts.misclassified_as_verwaltungsakt).toBe(1);
    expect(run.counts.by_doctype.unknown).toBe(1);
    expect(run.counts.by_doctype.kommunal_gebuehren).toBe(1);
  });

  it('carries what the baseline run said about the same document', () => {
    expect(build([result()]).documents[0]?.baseline_doctype).toBe('kommunale_vorlage');
  });

  it('names the same run for the same inputs, and a different one otherwise', () => {
    expect(noVorlageRunId('oparl', 'all', 'T')).toBe(noVorlageRunId('oparl', 'all', 'T'));
    expect(noVorlageRunId('oparl', 'all', 'T')).not.toBe(noVorlageRunId('oparl', 'dev', 'T'));
  });
});

describe('the report', () => {
  const config = resolveConfig();
  const run = buildNoVorlageRun({
    corpus: 'oparl',
    split: 'all',
    ranAt: '2026-08-03T12:00:00.000Z',
    results: [
      result(),
      result({ doc_id: 'oparl-x-2', doctype: 'kommunal_gebuehren', document_confidence: 0.4 }),
    ],
    baseline: new Map(),
    unprocessed: 0,
    margin: MARGIN,
    config,
  });
  const text = renderNoVorlageReport(run).join('\n');

  it('leads with the misclassification count, before anything that flatters', () => {
    // V2.T2: if real documents get confidently misclassified it is reported
    // prominently and not softened. "Prominently" is testable as "first".
    const misclassified = text.indexOf('Misclassified as a Verwaltungsakt');
    const refused = text.indexOf('Refused as `unknown`');
    expect(misclassified).toBeGreaterThan(-1);
    expect(misclassified).toBeLessThan(refused);
  });

  it('names every misclassified document with its confidence signals', () => {
    expect(text).toContain('oparl-x-2');
    expect(text).toContain('Placed on a statutory branch');
  });

  it('reports how close the corpus came to the decision boundary', () => {
    // Without this, "23/23 refused" cannot be told apart from "the corpus never
    // asked the classifier a hard question".
    expect(text).toContain('How hard was the refusal');
    expect(text).toContain('carries a remedy heading');
  });

  it('gives a worked example rather than a bare count', () => {
    const example = renderWorkedExample(run.documents[0]!).join('\n');
    expect(example).toContain('with the enum');
    expect(example).toContain('without it');
    expect(example).toContain('document_confidence');
  });
});
