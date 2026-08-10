import { errLine, installStreamGuards, outLine } from '../src/meta/cli.ts';
import { readManifest } from '../src/corpus/manifest.ts';
import { readLabels } from '../src/golden/labels.ts';
import { validityFor } from '../src/golden/validity.ts';
import { selectLlmAdapter } from '../src/llm/select.ts';
import { evaluateSplit } from '../src/eval/metrics.ts';
import {
  AUTHORITY_AB_RUN_KIND,
  noVorlageRunId,
  writeAuthorityAbRun,
  type AbFigures,
} from '../src/eval/no-vorlage.ts';
import { markdownTable } from '../src/eval/table.ts';
import { resolveConfig } from '../src/meta/config.ts';
import { processDocument } from '../src/extract/pipeline.ts';
import { shutdownOcr } from '../src/ocr/local.ts';
import { decideSecondOpinion } from '../src/ocr/second-opinion.ts';
import { analyzeDocument } from '../src/ocr/analyze.ts';
import type { PipelineResult } from '../src/contracts/result.ts';

installStreamGuards();

/**
 * `pnpm eval:authority-ab` — V3.T3.
 *
 * The same dev split twice, through the same pipeline, prompt, gate and match
 * rules. The only difference is whether the selective second opinion is allowed
 * to re-read a low-confidence letterhead.
 *
 * Four figures, reported either way — V3.T3 is explicit that a measured negative
 * is a better outcome than an untried idea, so this script has no notion of a
 * result it would rather not print:
 *
 * 1. `issuing_authority` precision
 * 2. `issuing_authority` recall
 * 3. `deadline_end` recall
 * 4. coverage at the configured threshold
 *
 * Neither arm writes a result file. Whichever ran last would otherwise stand as
 * "the" result for every other surface in the repo — the same rule `eval:ocr-ab`
 * follows, and for the same reason.
 */

const config = resolveConfig();
const manifest = readManifest();
const labels = readLabels();
const devIds = new Set(labels.filter((label) => label.split === 'dev').map((l) => l.doc_id));
const rows = manifest.documents.filter((row) => devIds.has(row.doc_id));

if (rows.length === 0) {
  errLine('no dev-split documents in the manifest — run `pnpm demo` first.');
  process.exit(1);
}

const selection = await selectLlmAdapter(config);
if (selection.note !== undefined) errLine(selection.note);
if (selection.fellBack) {
  errLine(
    'REFUSING: no live LLM backend. A before/after on extraction quality measured against the ' +
      'fixture adapter would compare two copies of the same recorded answer.',
  );
  process.exit(1);
}

interface Arm {
  label: string;
  results: PipelineResult[];
  /** Documents where the trigger fired — only meaningful on the "after" arm. */
  fired: string[];
  /** Documents that produced no result, with the reason. */
  missing: { docId: string; reason: string }[];
}

async function runArm(label: string, enabled: boolean): Promise<Arm> {
  const results: PipelineResult[] = [];
  const fired: string[] = [];
  const missing: { docId: string; reason: string }[] = [];
  for (const [index, row] of rows.entries()) {
    if (enabled) {
      const { result: ocr } = await analyzeDocument(row.doc_id, { config, manifest });
      if (decideSecondOpinion(ocr).fire) fired.push(row.doc_id);
    }
    const outcome = await processDocument(row.doc_id, {
      config,
      manifest,
      adapter: selection.adapter,
      ...(enabled ? { secondOpinion: { enabled: true } } : {}),
      dryRun: true,
    });
    if (outcome.result !== null) results.push(outcome.result);
    else {
      const reason =
        outcome.unavailable !== null
          ? `LlmUnavailable: ${outcome.unavailable.message}`
          : `SchemaViolation: ${outcome.violation?.message ?? 'unknown'}`;
      missing.push({ docId: row.doc_id, reason });
      errLine(`  [${label}] ${row.doc_id} produced no result — ${reason}`);
    }
    errLine(`  [${label}] ${index + 1}/${rows.length} ${row.doc_id}`);
  }
  return { label, results, fired, missing };
}

const before = await runArm('before', false);
const after = await runArm('after', true);

await shutdownOcr();

const validity = validityFor('synthetic');

/**
 * Both arms scored on **the same documents** — the intersection of the two
 * result sets.
 *
 * A schema violation on one arm and not the other is ordinary llama.cpp
 * non-determinism, and without this the two columns would have different
 * denominators: a difference in the table could then be the fallback working, or
 * simply one arm having been handed an easier document set. Whatever is dropped
 * is named below rather than quietly excluded.
 */
const scored = new Set(
  before.results.map((r) => r.doc_id).filter((id) => after.results.some((r) => r.doc_id === id)),
);
const droppedFor = (arm: Arm): string[] =>
  arm.results.map((r) => r.doc_id).filter((id) => !scored.has(id));

function rawFigures(arm: Arm): AbFigures {
  const common = arm.results.filter((r) => scored.has(r.doc_id));
  const report = evaluateSplit(labels, common, 'dev', validity);
  const row = (field: string) => report.rows.find((r) => r.field === field);
  const auto = common.filter((r) => r.gate_decision === 'auto').length;
  return {
    issuing_authority_precision: row('issuing_authority')?.precision ?? 0,
    issuing_authority_recall: row('issuing_authority')?.recall ?? 0,
    deadline_end_recall: row('deadline_end')?.recall ?? 0,
    coverage: common.length === 0 ? 0 : auto / common.length,
  };
}

function figures(raw: AbFigures): Record<string, string> {
  return {
    'issuing_authority precision': raw.issuing_authority_precision.toFixed(3),
    'issuing_authority recall': raw.issuing_authority_recall.toFixed(3),
    'deadline_end recall': raw.deadline_end_recall.toFixed(3),
    [`coverage at ${config.gateThreshold.toFixed(2)}`]: raw.coverage.toFixed(3),
  };
}

const beforeRaw = rawFigures(before);
const afterRaw = rawFigures(after);
const beforeFigures = figures(beforeRaw);
const afterFigures = figures(afterRaw);

const ranAt = new Date().toISOString();
const recordDir = writeAuthorityAbRun(
  {
    run_id: noVorlageRunId('synthetic-authority-ab', 'dev', ranAt),
    kind: AUTHORITY_AB_RUN_KIND,
    split: 'dev',
    ran_at: ranAt,
    gate_threshold: config.gateThreshold,
    scored: scored.size,
    fired: after.fired.length,
    offered: rows.length,
    before: beforeRaw,
    after: afterRaw,
    // V3.T3 — recorded rather than implied. The fallback improved every field
    // figure and still is not the default; the V3 run record says why.
    enabled_by_default: false,
  },
  config,
);

const delta = (a: string, b: string): string => {
  const d = Number(b) - Number(a);
  if (Math.abs(d) < 0.0005) return '—';
  return `${d > 0 ? '+' : ''}${d.toFixed(3)}`;
};

outLine('# Selective second opinion on the letterhead — before and after');
outLine('');
outLine(
  `dev split, n=${scored.size} documents scored in both arms, identical prompt, gate and match ` +
    'rules. The only difference is whether a low-confidence letterhead is re-read by the vision ' +
    'model.',
);
outLine('');
outLine(
  `before produced ${before.results.length} results, after produced ${after.results.length}; ` +
    `both columns are scored on the ${scored.size} they have in common, so a difference below ` +
    'cannot be one arm having had an easier document set.',
);
for (const arm of [before, after]) {
  for (const { docId, reason } of arm.missing) {
    outLine(`- no result on the ${arm.label} arm: ${docId} — ${reason}`);
  }
  for (const docId of droppedFor(arm)) {
    outLine(`- excluded from both columns: ${docId} (no result on the other arm)`);
  }
}
outLine('');
outLine(
  `the trigger fired on ${after.fired.length} of ${rows.length} documents ` +
    `(letterhead confidence below the configured threshold)`,
);
outLine('');
for (const line of markdownTable(
  ['figure', 'before', 'after', 'delta'],
  Object.keys(beforeFigures).map((key) => [
    key,
    beforeFigures[key]!,
    afterFigures[key]!,
    delta(beforeFigures[key]!, afterFigures[key]!),
  ]),
)) {
  outLine(line);
}

outLine('');
outLine(
  'coverage cannot rise here by construction: a field the vision model sourced carries no OCR ' +
    'confidence, `signals.ocr` is therefore unavailable, and the gate holds the document. The ' +
    'trade this buys is recall for review load, never the other way.',
);

if (after.fired.length > 0) {
  outLine('');
  outLine('documents where the trigger fired:');
  for (const docId of after.fired) outLine(`- ${docId}`);
}

errLine('');
errLine(`run record: ${recordDir}`);
