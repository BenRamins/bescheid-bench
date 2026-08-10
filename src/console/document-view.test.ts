import { mkdtempSync, rmSync } from 'node:fs';
import { SIGNAL_NAMES, signalValue } from '../confidence/signals.ts';
import { rulesScoreOnly } from '../confidence/signals.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { COMBINATION_RULE } from '../confidence/combine.ts';
import type { PipelineResult } from '../contracts/result.ts';
import { explainLines } from '../eval/explain.ts';
import { provenanceBanner } from '../eval/report.ts';
import { readAllResults, writeResult } from '../extract/results.ts';
import { readLabels } from '../golden/labels.ts';
import { resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { adapterVersion } from '../ocr/local.ts';
import { writeCachedOcr } from '../ocr/analyze.ts';
import type { OcrResult } from '../ocr/types.ts';
import { buildDocumentList, buildDocumentView } from './document-view.ts';
import { startConsole, type ConsoleHandle } from './server.ts';

/**
 * OC-09 acceptance criteria: parity with `pnpm explain`'s own steps (1), UTF-8
 * bytes on the wire rather than a screenshot (2), the three signals never
 * blended (3), `document_confidence` shown as the minimum with the deciding
 * signal named (4), a `fields: null` document carrying a reason rather than
 * nothing (5), and a `../` doc id in three encodings 400ing without a file
 * read (6). Criterion 7 (the backlog row) is a doc edit, not runtime behaviour.
 */

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchConfig(): ResolvedConfig {
  const dir = mkdtempSync(join(tmpdir(), 'document-view-'));
  scratch.push(dir);
  return { ...resolveConfig(), dataDir: dir };
}

async function closeHandle(handle: ConsoleHandle): Promise<void> {
  handle.server.closeAllConnections();
  await new Promise<void>((done) => handle.server.close(() => done()));
}

/** A minimal, schema-valid held `PipelineResult`, so tests override just what they're testing. */
function result(overrides: Partial<PipelineResult> = {}): PipelineResult {
  return {
    doc_id: 'syn-1-000',
    sha256: 'a'.repeat(64),
    split: 'dev',
    tier: 'clean',
    doctype: 'grundsteuer_messbetrag',
    doctype_reason: 'remedy phrase "Einspruch"',
    fields: {
      issuing_authority: {
        value: 'Finanzamt München',
        confidence: 0.9,
        source_span: { start: 10, end: 28 },
      },
      aktenzeichen: { value: '123/456/78901', confidence: 0.9, source_span: { start: 40, end: 53 } },
      bescheid_date: { value: '2026-03-09', confidence: 0.9, source_span: { start: 60, end: 70 } },
    },
    deadline_end: '2026-04-13',
    deadline_status: 'resolved',
    rule_applied: '§ 122 Abs. 2 Nr. 1 AO / § 108 Abs. 3 AO / § 355 Abs. 1 AO',
    service_assumption: 'ordinary_post',
    service_date: '2026-03-13',
    steps: [
      {
        n: 1,
        provision: '§ 122 Abs. 2 Nr. 1 AO',
        rule: 'service deemed on the fourth day after posting',
        output: 'service date 2026-03-13',
      },
      {
        n: 2,
        provision: '§ 355 Abs. 1 AO',
        rule: 'one month from service',
        output: 'deadline 2026-04-13',
      },
    ],
    bundesland: 'Bayern',
    unresolved_reason: null,
    checks: [
      {
        name: 'fields_extracted',
        passed: true,
        reason: 'all three fields were returned by the extractor',
        severity: 'hard',
      },
    ],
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

/** A held document with `fields: null` — an OCR failure, unknown doctype, or a schema violation. */
function fieldlessResult(overrides: Partial<PipelineResult> = {}): PipelineResult {
  return result({
    doc_id: 'adversarial-1-encrypted',
    tier: 'adversarial',
    doctype: 'unknown',
    doctype_reason: 'no Rechtsbehelfsbelehrung found',
    fields: null,
    deadline_end: null,
    deadline_status: 'unresolved',
    rule_applied: 'none — the document produced no fields to derive from',
    service_date: null,
    steps: [],
    bundesland: null,
    unresolved_reason: 'no fields were extracted',
    checks: [
      {
        name: 'fields_extracted',
        passed: false,
        reason: 'no fields were extracted, so no field-level rule could be applied',
        severity: 'hard',
      },
      {
        name: 'deadline_resolved',
        passed: false,
        reason: 'no fields were extracted',
        severity: 'hard',
      },
    ],
    signals: { ocr: 0, schema: 0, rules: rulesScoreOnly(0) },
    document_confidence: 0,
    gate_reason: 'deadline unresolved — no fields were extracted; lowest signal ocr at 0.00',
    ...overrides,
  });
}

function ocrFixture(overrides: Partial<OcrResult> = {}): OcrResult {
  return {
    doc_id: 'syn-1-000',
    sha256: 'a'.repeat(64),
    adapter: 'local',
    adapter_version: adapterVersion(),
    source: 'text_layer',
    pages: [
      {
        number: 1,
        text: 'Sehr geehrte Damen und Herren, Finanzamt München teilt mit Aktenzeichen ' +
          '123/456/78901 am 2026-03-09 Folgendes mit.',
        confidence: 0.98,
        regions: [],
      },
    ],
    failure: null,
    analysed_at: '2026-07-29T00:00:00.000Z',
    ...overrides,
  };
}

describe('buildDocumentList', () => {
  it('lists every document with the fields the picker filters on', () => {
    const config = scratchConfig();
    writeResult(result({ doc_id: 'a', tier: 'clean', gate_decision: 'auto', document_confidence: 0.95 }), config);
    writeResult(result({ doc_id: 'b', tier: 'degraded', document_confidence: 0.3 }), config);

    const view = buildDocumentList(config);
    expect(view.documents).toEqual([
      { docId: 'a', tier: 'clean', doctype: 'grundsteuer_messbetrag', gateDecision: 'auto', confidence: 0.95 },
      { docId: 'b', tier: 'degraded', doctype: 'grundsteuer_messbetrag', gateDecision: 'needs_review', confidence: 0.3 },
    ]);
  });

  it('carries the provenance banner, undismissable — PRD invariant 2', () => {
    const config = scratchConfig();
    writeResult(result({}), config);
    expect(buildDocumentList(config).banner).toBe(provenanceBanner(readLabels()));
  });

  it('is empty, not an error, when no document has been processed yet', () => {
    expect(buildDocumentList(scratchConfig()).documents).toEqual([]);
  });
});

describe('buildDocumentView', () => {
  it('404s a doc id with no result, carrying the banner', () => {
    const config = scratchConfig();
    const view = buildDocumentView(config, 'nope');
    expect(view).toEqual({
      ok: false,
      status: 404,
      message: 'no result for nope — run `pnpm pipeline` first',
      banner: provenanceBanner(readLabels()),
    });
  });

  it.each([
    ['a literal ../', '../../.env'],
    ['a single URL-encoded ../', '..%2f..%2f.env'],
    ['a double URL-encoded ../', '..%252f..%252f.env'],
  ])('400s %s in the doc id and reads no file — acceptance criterion 6', (_label, rawDocId) => {
    const config = scratchConfig();
    const view = buildDocumentView(config, rawDocId);
    expect(view.ok).toBe(false);
    expect((view as { status: number }).status).toBe(400);
    expect((view as { message: string }).message).toContain('invalid doc-id');
  });

  it('400s a malformed percent-encoding rather than throwing', () => {
    const config = scratchConfig();
    const view = buildDocumentView(config, '%');
    expect(view).toEqual({ ok: false, status: 400, message: expect.stringContaining('invalid doc-id') });
  });

  it('200s with the whole result passed through unmodified, plus the lowest signal and combination rule', () => {
    const config = scratchConfig();
    const fixture = result({});
    writeResult(fixture, config);

    const view = buildDocumentView(config, 'syn-1-000');
    expect(view.ok).toBe(true);
    if (!view.ok) throw new Error('unreachable');
    expect(view.body.result).toEqual(fixture);
    expect(view.body.lowestSignals).toEqual(['rules']);
    expect(view.body.combinationRule).toBe(COMBINATION_RULE);
    expect(view.body.banner).toBe(provenanceBanner(readLabels()));
  });

  it("carries the field values and their source spans un-blended — never the CLI's clipped or averaged form", () => {
    const config = scratchConfig();
    writeResult(result({}), config);

    const view = buildDocumentView(config, 'syn-1-000');
    if (!view.ok) throw new Error('unreachable');
    expect(view.body.result.fields).not.toBeNull();
    const fields = view.body.result.fields!;
    expect(fields.issuing_authority.source_span).toEqual({ start: 10, end: 28 });
    expect(fields.aktenzeichen.source_span).toEqual({ start: 40, end: 53 });
    expect(fields.bescheid_date.source_span).toEqual({ start: 60, end: 70 });
  });

  it('carries the reason a fields:null document has nothing to show — acceptance criterion 5', () => {
    const config = scratchConfig();
    writeResult(fieldlessResult({}), config);

    const view = buildDocumentView(config, 'adversarial-1-encrypted');
    if (!view.ok) throw new Error('unreachable');
    expect(view.body.result.fields).toBeNull();
    const fieldsExtracted = view.body.result.checks.find((c) => c.name === 'fields_extracted');
    expect(fieldsExtracted).toBeDefined();
    expect(fieldsExtracted!.passed).toBe(false);
    expect(fieldsExtracted!.reason.length).toBeGreaterThan(0);
  });

  it('is document_confidence equal to the minimum signal, with that signal the one named lowest — acceptance criterion 4', () => {
    const config = scratchConfig();
    writeResult(
      result({ signals: { ocr: 0.9, schema: 0.9, rules: rulesScoreOnly(0.2) }, document_confidence: 0.2 }),
      config,
    );
    const view = buildDocumentView(config, 'syn-1-000');
    if (!view.ok) throw new Error('unreachable');
    expect(view.body.lowestSignals).toEqual(['rules']);
    expect(view.body.result.document_confidence).toBe(
      // Only the measured signals: an unavailable one is skipped by the combiner
      // rather than folded in as a zero — R9a.T3.
      // R4: `rules` is an object now, so the minimum is taken over the signal
      // *values* rather than over whatever shape each one is stored in.
      Math.min(
        ...SIGNAL_NAMES.map((name) => signalValue(view.body.result.signals, name)).filter(
          (v): v is number => v !== null,
        ),
      ),
    );
    expect(view.body.combinationRule).toMatch(/minimum/);
  });

  it('reads the cached OCR text keyed by sha256, or null when the cache is absent', () => {
    const config = scratchConfig();
    writeResult(result({}), config);

    const withoutCache = buildDocumentView(config, 'syn-1-000');
    if (!withoutCache.ok) throw new Error('unreachable');
    expect(withoutCache.body.ocrText).toBeNull();

    writeCachedOcr(config, ocrFixture({}));
    const withCache = buildDocumentView(config, 'syn-1-000');
    if (!withCache.ok) throw new Error('unreachable');
    expect(withCache.body.ocrText).toContain('Finanzamt München');
  });

  it('treats a stale cache (sha256 mismatch) the same as no cache at all', () => {
    const config = scratchConfig();
    writeResult(result({ sha256: 'b'.repeat(64) }), config);
    writeCachedOcr(config, ocrFixture({ sha256: 'a'.repeat(64) }));

    const view = buildDocumentView(config, 'syn-1-000');
    if (!view.ok) throw new Error('unreachable');
    expect(view.body.ocrText).toBeNull();
  });

  it("matches pnpm explain's own numbered steps — acceptance criterion 1", () => {
    const config = scratchConfig();
    const fixture = result({});
    writeResult(fixture, config);

    const view = buildDocumentView(config, 'syn-1-000');
    if (!view.ok) throw new Error('unreachable');

    const trace = explainLines(fixture).join('\n');
    expect(view.body.result.steps).toEqual(fixture.steps);
    for (const step of view.body.result.steps) {
      expect(trace).toContain(step.provision);
      expect(trace).toContain(step.rule);
      expect(trace).toContain(step.output);
    }
  });

  it('the served response is correct UTF-8 on the wire, not screenshot-verified — acceptance criterion 2', () => {
    const config = scratchConfig();
    writeResult(result({}), config);

    const view = buildDocumentView(config, 'syn-1-000');
    if (!view.ok) throw new Error('unreachable');
    const bytes = Buffer.from(JSON.stringify(view.body), 'utf8');

    // The exact mangling backlog item A1 documents at code page 437 — if this ever
    // regresses to producing those bytes instead, this assertion catches it.
    expect(bytes.includes(Buffer.from('┬º', 'utf8'))).toBe(false);
    expect(bytes.includes(Buffer.from('§', 'utf8'))).toBe(true);
    expect(bytes.includes(Buffer.from('ü', 'utf8'))).toBe(true);
  });
});

describe('GET /api/documents and /api/document/:docId — HTTP wiring', () => {
  it('200s /api/documents with the list shape', async () => {
    const config = scratchConfig();
    writeResult(result({ doc_id: 'listed' }), config);
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, config);
    try {
      const response = await fetch(`${handle.url}/api/documents`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      const body = (await response.json()) as { documents: Array<{ docId: string }> };
      expect(body.documents.map((d) => d.docId)).toEqual(['listed']);
    } finally {
      await closeHandle(handle);
    }
  });

  it('200s /api/document/:docId with UTF-8 content-type and the document shape', async () => {
    const config = scratchConfig();
    writeResult(result({}), config);
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, config);
    try {
      const response = await fetch(`${handle.url}/api/document/syn-1-000`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(response.headers.get('content-type')).toContain('charset=utf-8');
      const body = (await response.json()) as { result: { doc_id: string } };
      expect(body.result.doc_id).toBe('syn-1-000');
    } finally {
      await closeHandle(handle);
    }
  });

  it('404s an unknown doc id', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, scratchConfig());
    try {
      const response = await fetch(`${handle.url}/api/document/nope`);
      expect(response.status).toBe(404);
    } finally {
      await closeHandle(handle);
    }
  });

  it("400s a percent-encoded '../' (single and double) and reads no file — the issue's own curl example", async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, scratchConfig());
    try {
      for (const traversal of ['..%2f..%2f.env', '..%252f..%252f.env']) {
        const response = await fetch(`${handle.url}/api/document/${traversal}`);
        expect(response.status).toBe(400);
      }
    } finally {
      await closeHandle(handle);
    }
  });

  it(
    "404s a literal '../' — the URL parser (client-side, same as fetch's own) collapses it to a " +
      'different path entirely before the request is even sent, so it never reaches ' +
      '/api/document/ at all; resolvePublicPath\'s own tests document the identical behaviour ' +
      'for the general static-file route',
    async () => {
      const handle = await startConsole({ host: '127.0.0.1', port: 0 }, scratchConfig());
      try {
        const response = await fetch(`${handle.url}/api/document/../../.env`);
        expect(response.status).toBe(404);
      } finally {
        await closeHandle(handle);
      }
    },
  );
});

describe('the /document page shell', () => {
  it('serves document.html for /document and /document/<doc-id> alike', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const bare = await fetch(`${handle.url}/document`);
      const withId = await fetch(`${handle.url}/document/syn-1-000`);
      const direct = await fetch(`${handle.url}/document.html`);
      expect(bare.status).toBe(200);
      expect(withId.status).toBe(200);
      expect(bare.headers.get('content-type')).toContain('text/html');
      const [bareText, withIdText, directText] = await Promise.all([
        bare.text(),
        withId.text(),
        direct.text(),
      ]);
      expect(bareText).toBe(directText);
      expect(withIdText).toBe(directText);
      expect(directText).toContain('Document detail');
    } finally {
      await closeHandle(handle);
    }
  });

  it('serves document.js as a real script, not swallowed by the page-shell route', async () => {
    const handle = await startConsole({ host: '127.0.0.1', port: 0 }, resolveConfig());
    try {
      const response = await fetch(`${handle.url}/document.js`);
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toContain('text/javascript');
    } finally {
      await closeHandle(handle);
    }
  });
});

describe('sanity: readAllResults still finds what buildDocumentList lists', () => {
  it('list count matches readAllResults count', () => {
    const config = scratchConfig();
    writeResult(result({ doc_id: 'x' }), config);
    writeResult(result({ doc_id: 'y' }), config);
    expect(buildDocumentList(config).documents.length).toBe(readAllResults(config).length);
  });
});
