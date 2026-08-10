import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { PipelineResult } from '../contracts/result.ts';
import type { JsonSchema, LlmAdapter, LlmCompletion } from '../llm/types.ts';
import { resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { generateAll, runSummaryLines, toRubricInput } from './run.ts';
import { generatedDir, generatedPath, readAllGenerated, readGenerated } from './store.ts';

/**
 * The batch loop and the store.
 *
 * Runs against a throwaway `$DATA_DIR` under the OS temp directory rather than
 * the suite's fixture tree: this file writes, and R4's rule that the evaluated
 * artefacts are never a test input applies just as much to a directory the
 * fixture tree owns.
 */

const scratch = mkdtempSync(join(tmpdir(), 'generate-store-'));
const config: ResolvedConfig = { ...resolveConfig(), dataDir: scratch };

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

const subSignal = { value: 1, checks: [], failing: [] };

function result(docId: string, overrides: Partial<PipelineResult> = {}): PipelineResult {
  const field = (value: string) => ({ value, confidence: 0.98, source_span: null });
  return {
    doc_id: docId,
    sha256: 'a'.repeat(64),
    split: 'dev',
    tier: 'clean',
    doctype: 'grundsteuer_messbetrag',
    doctype_reason: 'the heading is a Messbescheid',
    fields: {
      issuing_authority: field('Finanzamt Köln-Süd'),
      aktenzeichen: field('143 271 50815'),
      bescheid_date: field('2025-04-23'),
    },
    deadline_end: '2025-05-28',
    deadline_status: 'resolved',
    rule_applied: '§ 355 AO',
    service_assumption: 'ordinary_post',
    service_date: '2025-04-26',
    steps: [],
    bundesland: 'Nordrhein-Westfalen',
    unresolved_reason: null,
    checks: [],
    signals: {
      ocr: 0.98,
      schema: 1,
      rules: {
        value: 1,
        format: subSignal,
        registry: subSignal,
        plausibility: subSignal,
        support: subSignal,
        completeness: subSignal,
      },
    },
    document_confidence: 0.98,
    gate_decision: 'auto',
    gate_reason: 'confidence 0.98 meets the threshold 0.85',
    gate_threshold: 0.85,
    provenance: {
      ocr_adapter: 'local',
      ocr_source: 'text_layer',
      ocr_confidence: 0.98,
      llm_adapter: 'stub',
      llm_mode: 'stub',
      model: 'stub',
      endpoint: null,
      prompt_version: 'extract.v2',
      repaired: false,
    },
    extracted_at: '2026-08-04T00:00:00.000Z',
    ...overrides,
  } as PipelineResult;
}

const ANSWER = {
  summary: 'Das Finanzamt Köln-Süd hat den Messbetrag neu festgesetzt.',
  action_items: ['Prüfen Sie die Grundstücksdaten bis zum 28.05.2025.'],
  draft_body: 'Sehr geehrte Damen und Herren,\n\ndie Frist endet am 28.05.2025.\n\nMit freundlichen Grüßen',
};

const adapter: LlmAdapter = {
  name: 'stub',
  complete: (_prompt: string, _schema: JsonSchema): Promise<LlmCompletion> =>
    Promise.resolve({ value: ANSWER, mode: 'stub', model: 'stub-model', repaired: false }),
};

describe('generateAll', () => {
  const results = [
    result('syn-1-000'),
    result('syn-1-001', {
      gate_decision: 'needs_review',
      gate_reason: 'confidence 0.42 is below the threshold 0.85',
    }),
    result('syn-1-002'),
  ];

  it('generates for the admitted documents and skips the held one', async () => {
    const pages: string[] = [];
    const summary = await generateAll({
      results,
      adapter,
      config,
      pageTextFor: (docId) => {
        pages.push(docId);
        return Promise.resolve('SEITENTEXT');
      },
      now: () => '2026-08-04T12:00:00.000Z',
    });

    expect(summary.generated.map((document) => document.doc_id)).toEqual([
      'syn-1-000',
      'syn-1-002',
    ]);
    expect(summary.skipped.map((entry) => entry.doc_id)).toEqual(['syn-1-001']);
    expect(summary.failed).toEqual([]);

    // The held document costs nothing: its page is never read.
    expect(pages).toEqual(['syn-1-000', 'syn-1-002']);
  });

  it('writes one file per generated document, and none for the held one — G1.T3', () => {
    expect(readdirSync(generatedDir(config)).sort()).toEqual([
      'syn-1-000.json',
      'syn-1-002.json',
    ]);
    expect(existsSync(generatedPath(config, 'syn-1-001'))).toBe(false);
    expect(readGenerated('syn-1-001', config)).toBeNull();
  });

  it('round-trips through the store under its own schema', () => {
    const stored = readGenerated('syn-1-000', config);
    expect(stored).not.toBeNull();
    expect(stored?.prompt_version).toBe('generate.v2');
    expect(stored?.draft_reply).toContain('143 271 50815');
    expect(readAllGenerated(config).map((document) => document.doc_id)).toEqual([
      'syn-1-000',
      'syn-1-002',
    ]);
  });

  it('keeps generated text out of the results directory', () => {
    // The property that makes "no existing metric may move" true by
    // construction: `readAllResults` reads `results/` flat, and nothing this
    // module writes lands there.
    expect(generatedDir(config)).not.toContain(join(scratch, 'results'));
    expect(existsSync(join(scratch, 'results'))).toBe(false);
  });

  it('maps a stored document onto the rubric input without re-reading anything', () => {
    const stored = readGenerated('syn-1-000', config)!;
    const input = toRubricInput(stored);
    expect(input.issuing_authority).toBe('Finanzamt Köln-Süd');
    expect(input.deadline_end).toBe('2025-05-28');
    // Check four grades the draft's remedy against the statute the deadline was
    // derived under, so the rule has to survive the store round trip too.
    expect(input.rule_applied).toBe(stored.rule_applied);
  });

  it('reports failures by name in the summary lines', async () => {
    const down: LlmAdapter = {
      name: 'down',
      complete: () => Promise.resolve({ value: {}, mode: 'stub', model: 'stub', repaired: false }),
    };
    const summary = await generateAll({
      results: [result('syn-1-003')],
      adapter: down,
      config,
      dryRun: true,
      pageTextFor: () => Promise.resolve(''),
    });

    expect(summary.generated).toEqual([]);
    expect(summary.failed).toHaveLength(1);
    const lines = runSummaryLines(summary).join('\n');
    expect(lines).toContain('generated: 0');
    expect(lines).toContain('syn-1-003');
  });

  it('writes nothing on a dry run', () => {
    expect(existsSync(generatedPath(config, 'syn-1-003'))).toBe(false);
  });
});
