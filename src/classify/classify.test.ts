import { afterAll, describe, expect, it } from 'vitest';
import { analyzeDocument } from '../ocr/analyze.ts';
import { shutdownOcr } from '../ocr/local.ts';
import { REMEDY_HEADING, classify, classifyDocument, DocTypeUnknown, isInconclusive } from './classify.ts';
import type { OcrResult } from '../ocr/types.ts';
import type { LlmAdapter } from '../llm/types.ts';

afterAll(async () => {
  await shutdownOcr();
});

/** A one-page OcrResult built from raw text, for the fixture cases. */
function fixture(text: string): OcrResult {
  const lines = text.split('\n');
  // The shared pattern, not a second copy of it: a fixture that split its
  // regions on a narrower rule than production would hide exactly the R8 bug.
  const remedyStart = lines.findIndex((line) => REMEDY_HEADING.test(line));
  const region = (kind: 'letterhead' | 'body' | 'remedy', body: string[]) => ({
    kind,
    text: body.join('\n'),
    bbox: { x: 0, y: 0, width: 100, height: 10 },
    confidence: 0.99,
  });

  const letterhead = lines.slice(0, 3);
  const body = remedyStart === -1 ? lines.slice(3) : lines.slice(3, remedyStart);
  const remedy = remedyStart === -1 ? [] : lines.slice(remedyStart);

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
          region('letterhead', letterhead),
          region('body', body),
          ...(remedy.length > 0 ? [region('remedy', remedy)] : []),
        ],
      },
    ],
    failure: null,
    analysed_at: '2026-07-29T00:00:00.000Z',
  };
}

const TAX_PAGE = [
  'Finanzamt München',
  'Deroystraße 20, 80335 München',
  'Bescheiddatum: 23.04.2025',
  'Bescheid über den Grundsteuermessbetrag',
  'Aktenzeichen: 068/297/43699',
  'Rechtsbehelfsbelehrung',
  'Gegen diesen Bescheid kann innerhalb eines Monats nach Bekanntgabe Einspruch',
  'eingelegt werden (§ 355 Abs. 1 AO).',
].join('\n');

const MUNICIPAL_PAGE = [
  'Stadt Leipzig',
  'Martin-Luther-Ring 4, 04109 Leipzig',
  'Bescheiddatum: 12.05.2025',
  'Gebührenbescheid über Abfallentsorgungsgebühren',
  'Aktenzeichen: 42-0471-1220',
  'Rechtsbehelfsbelehrung',
  'Gegen diesen Bescheid kann innerhalb eines Monats nach Bekanntgabe Widerspruch',
  'erhoben werden (§ 70 Abs. 1 VwGO).',
].join('\n');

describe('rule-first classification', () => {
  it('classifies a Finanzamt notice carrying an Einspruch formula', () => {
    const result = classify(fixture(TAX_PAGE));
    expect(result.doctype).toBe('grundsteuer_messbetrag');
    expect(result.decided_by).toBe('rules');
    expect(result.evidence.remedy_phrase).toBe('Einspruch');
    expect(result.evidence.authority).toBe('Finanzamt München');
  });

  it('classifies a municipal notice carrying a Widerspruch formula', () => {
    const result = classify(fixture(MUNICIPAL_PAGE));
    expect(result.doctype).toBe('kommunal_gebuehren');
    expect(result.evidence.remedy_phrase).toBe('Widerspruch');
    expect(result.evidence.authority_pattern).toBe('Stadt/Gemeinde <Ort>');
  });

  it('names the evidence it used and never returns an empty reason', () => {
    for (const page of [TAX_PAGE, MUNICIPAL_PAGE]) {
      const result = classify(fixture(page));
      expect(result.reason).not.toBe('');
      expect(result.reason).toContain(result.evidence.remedy_phrase!);
      expect(result.reason).toContain(result.evidence.authority!);
    }
  });
});

// F4 spec rule 2 and acceptance criterion 2.
describe('the unknown short-circuit', () => {
  it('returns unknown when the Rechtsbehelfsbelehrung has been removed', () => {
    const withoutRemedy = TAX_PAGE.split('\n').slice(0, 5).join('\n');
    const result = classify(fixture(withoutRemedy));

    expect(result.doctype).toBe('unknown');
    expect(result.evidence.has_rechtsbehelfsbelehrung).toBe(false);
    expect(result.reason).toContain('no Rechtsbehelfsbelehrung');
    // Rule 2 is absolute: a perfectly readable Finanzamt letterhead does not
    // rescue a document that carries no remedy instruction.
    expect(result.evidence.authority).toBe('Finanzamt München');
  });

  it('returns unknown when a remedy heading names neither statutory remedy', () => {
    const page = [...TAX_PAGE.split('\n').slice(0, 5), 'Rechtsbehelfsbelehrung', 'Siehe Anlage.'].join(
      '\n',
    );
    const result = classify(fixture(page));
    expect(result.doctype).toBe('unknown');
    expect(result.reason).toContain('undetermined');
  });

  it('returns unknown when the remedy names both branches', () => {
    const page = [
      ...TAX_PAGE.split('\n').slice(0, 5),
      'Rechtsbehelfsbelehrung',
      'Einspruch oder Widerspruch sind zulässig.',
    ].join('\n');
    expect(classify(fixture(page)).doctype).toBe('unknown');
  });

  it('never sends a document with no remedy instruction to the model', async () => {
    let calls = 0;
    const adapter: LlmAdapter = {
      name: 'counting',
      complete: async () => {
        calls += 1;
        return { value: { doctype: 'grundsteuer_messbetrag', reason: 'x' }, mode: 'stub', model: 'stub', repaired: false };
      },
    };

    const withoutRemedy = TAX_PAGE.split('\n').slice(0, 5).join('\n');
    const result = await classifyDocument(fixture(withoutRemedy), adapter);

    expect(calls).toBe(0);
    expect(result.doctype).toBe('unknown');
    expect(isInconclusive(result)).toBe(false);
  });
});

/**
 * R8 — run 1 recognised exactly one spelling, so a real notice headed
 * `Rechtsmittelbelehrung` classified as `unknown` and lost its deadline. The
 * widening stops at the point where recognising more would start inventing
 * Verwaltungsakte.
 */
describe('the spellings a remedy heading actually uses', () => {
  const alternates = [
    'Rechtsmittelbelehrung',
    'Belehrung über den Rechtsbehelf',
    'Belehrung über den zulässigen Rechtsbehelf',
  ];

  for (const heading of alternates) {
    it(`classifies a notice headed "${heading}"`, () => {
      const page = [...TAX_PAGE.split('\n').slice(0, 5), heading, ...TAX_PAGE.split('\n').slice(6)].join(
        '\n',
      );
      const result = classify(fixture(page));
      expect(`${heading}: ${result.doctype}`).toBe(`${heading}: grundsteuer_messbetrag`);
      expect(result.evidence.has_rechtsbehelfsbelehrung).toBe(true);
    });
  }

  it('does not read "kein Rechtsbehelf gegeben" as a remedy instruction', () => {
    // An informational letter. Treating the bare word as a heading would put a
    // statutory deadline on a document that has none — the failure this
    // artefact exists to prevent, reached from the other side.
    const page = [
      'Finanzamt München',
      'Deroystraße 20, 80335 München',
      'Bescheiddatum: 23.04.2025',
      'Mitteilung über den Eingang Ihrer Erklärung',
      'Aktenzeichen: 068/297/43699',
      'Gegen diese Mitteilung ist kein Rechtsbehelf gegeben, da sie keinen',
      'Verwaltungsakt darstellt. Ein Einspruch ist daher nicht statthaft.',
    ].join('\n');

    const result = classify(fixture(page));
    expect(result.doctype).toBe('unknown');
    expect(result.evidence.has_rechtsbehelfsbelehrung).toBe(false);
  });

  it('is declared once, and the classifier re-exports the region module\'s copy', async () => {
    const regions = await import('../ocr/regions.ts');
    expect(REMEDY_HEADING).toBe(regions.REMEDY_HEADING);
  });
});

describe('the model as a tie-breaker', () => {
  const ambiguous = [...TAX_PAGE.split('\n').slice(0, 5), 'Rechtsbehelfsbelehrung', 'Siehe Anlage.'].join(
    '\n',
  );

  it('is consulted only when the rules are inconclusive', async () => {
    let calls = 0;
    const adapter: LlmAdapter = {
      name: 'stub',
      complete: async () => {
        calls += 1;
        return {
          value: { doctype: 'grundsteuer_messbetrag', reason: 'Grundsteuermessbetrag im Titel' },
          mode: 'stub',
          model: 'stub',
          repaired: false,
        };
      },
    };

    await classifyDocument(fixture(TAX_PAGE), adapter);
    expect(calls).toBe(0);

    const rescued = await classifyDocument(fixture(ambiguous), adapter);
    expect(calls).toBe(1);
    expect(rescued.doctype).toBe('grundsteuer_messbetrag');
    expect(rescued.decided_by).toBe('llm');
    expect(rescued.prompt_version).toBe('classify.v2');
    expect(rescued.reason).toContain('classify.v2');
  });

  it('falls back to unknown when the model answers with something else', async () => {
    const adapter: LlmAdapter = {
      name: 'stub',
      complete: async () => ({ value: { doctype: 'steuerbescheid' }, mode: 'stub', model: 'stub', repaired: false }),
    };
    expect((await classifyDocument(fixture(ambiguous), adapter)).doctype).toBe('unknown');
  });
});

describe('classification on real corpus documents', () => {
  it('classifies a clean tax document from its own OCR result', async () => {
    const { result } = await analyzeDocument('syn-1-000');
    expect(classify(result).doctype).toBe('grundsteuer_messbetrag');
  });

  it('classifies a clean municipal document from its own OCR result', async () => {
    const { result } = await analyzeDocument('syn-1-001');
    expect(classify(result).doctype).toBe('kommunal_gebuehren');
  });
});

describe('DocTypeUnknown', () => {
  it('carries the document and the reason', () => {
    const error = new DocTypeUnknown('syn-1-000', 'no Rechtsbehelfsbelehrung');
    expect(error.name).toBe('DocTypeUnknown');
    expect(error.message).toContain('syn-1-000');
    expect(error.reason).toBe('no Rechtsbehelfsbelehrung');
  });
});
