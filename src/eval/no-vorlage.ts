import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { DOCTYPES } from '../contracts/doctype.ts';
import { PipelineResultSchema, type PipelineResult } from '../contracts/result.ts';
import { dataPaths, type ResolvedConfig } from '../meta/config.ts';
import { markdownTable } from './table.ts';

/**
 * The out-of-domain result, measured rather than asserted — V2.
 *
 * Run 2 reported: 23 of 23 real OParl documents classified `kommunale_vorlage`,
 * derived `unresolved`, held with `doctype_out_of_domain`. Nothing was
 * auto-approved. Read as a claim about judgement, that is close to a tautology.
 * The classifier finds a Beratungsfolge, maps it to a DocType, and **that
 * DocType hardcodes `unresolved`**. The chain proves the wiring is connected end
 * to end. It does not prove the pipeline would decline a document it had no
 * prepared answer for.
 *
 * So the same 23 documents are run again with `kommunale_vorlage` removed from
 * the enum entirely — grammar included, so the model is never offered it either.
 * Now the only answers available are the two Verwaltungsakt DocTypes and
 * `unknown`, and every refusal has to come from evidence on the page.
 *
 * The two outcomes and what each would mean:
 *
 * - **`unknown` on evidence** — rule 2 fired: no Rechtsbehelfsbelehrung, so not
 *   a Verwaltungsakt for this evaluation, whatever else the page says. That is
 *   the refusal path working without the enum holding it up.
 * - **classified as a Verwaltungsakt** — the pipeline placed a council paper on
 *   a statutory branch and will derive a deadline for it. **This is the single
 *   most valuable finding available in this repo** and is reported first, with
 *   the confidence signals, whatever it costs the headline.
 */

export const NO_VORLAGE_RUN_KIND = 'oparl-no-vorlage';

const DoctypeCountSchema = z.record(z.enum(DOCTYPES), z.number().int().min(0));

export const NoVorlageDocumentSchema = z.object({
  doc_id: z.string(),
  split: z.string(),
  doctype: z.enum(DOCTYPES),
  /** What the run *with* the enum answered, for the same document. */
  baseline_doctype: z.enum(DOCTYPES).nullable(),
  decided_by: z.string(),
  doctype_reason: z.string(),
  gate_decision: z.string(),
  gate_reason: z.string(),
  document_confidence: z.number(),
  ocr_signal: z.number().nullable(),
  schema_signal: z.number(),
  rules_signal: z.number(),
  deadline_status: z.string(),
  deadline_end: z.string().nullable(),
});

/**
 * How far the corpus sits from the decision boundary — V2.T2.
 *
 * A refusal count on its own does not say whether the refusal was *hard*. Rule 2
 * declines a document that carries no Rechtsbehelfsbelehrung, so the count that
 * decides whether 23/23 is impressive or trivial is: how many of these documents
 * come anywhere near carrying one?
 *
 * Recorded in the run rather than derived by a reader, because it is the
 * difference between "the pipeline discriminates" and "the corpus never asked it
 * to". Both are worth knowing and only one of them is a compliment.
 */
export const MarginSchema = z.object({
  /** Carry a remedy heading in any of its three accepted spellings. */
  remedy_heading: z.number().int().min(0),
  /** Name `Einspruch` or `Widerspruch` anywhere on the page. */
  remedy_phrase: z.number().int().min(0),
  /** Contain the substring `rechtsbehelf` at all, heading or not. */
  bare_rechtsbehelf: z.number().int().min(0),
  /** Carry a council-paper structural marker — a Beratungsfolge and friends. */
  vorlage_marker: z.number().int().min(0),
});
export type Margin = z.infer<typeof MarginSchema>;

export const NoVorlageRunSchema = z.object({
  run_id: z.string(),
  kind: z.literal(NO_VORLAGE_RUN_KIND),
  corpus: z.string(),
  split: z.string(),
  ran_at: z.string(),
  /** Always false here — the whole point of the run. Recorded, not implied. */
  out_of_domain_enabled: z.literal(false),
  ocr_adapter: z.string(),
  llm_adapter: z.string(),
  llm_modes: z.array(z.string()),
  models: z.array(z.string()),
  gate_threshold: z.number(),
  counts: z.object({
    documents: z.number().int(),
    by_doctype: DoctypeCountSchema,
    auto: z.number().int(),
    needs_review: z.number().int(),
    /** Refused, or the model could not be asked — no result file either way. */
    unprocessed: z.number().int(),
    /** Placed on a statutory branch: the finding that matters. */
    misclassified_as_verwaltungsakt: z.number().int(),
    /** Refused because the page carries no remedy instruction. */
    unknown_on_evidence: z.number().int(),
  }),
  margin: MarginSchema,
  documents: z.array(NoVorlageDocumentSchema),
});

export type NoVorlageDocument = z.infer<typeof NoVorlageDocumentSchema>;
export type NoVorlageRun = z.infer<typeof NoVorlageRunSchema>;

/**
 * A refusal reached by reading the page, as opposed to one reached by lookup.
 *
 * The rule-2 reason string is the evidence: it names the *absence of a
 * Rechtsbehelfsbelehrung* as the ground for declining, which is a statement
 * about this document rather than about an enum. Matched on the phrase the
 * classifier actually writes, so a rewording of that reason fails the test in
 * `no-vorlage.test.ts` rather than silently reclassifying every refusal.
 */
export const EVIDENCE_REFUSAL = /no Rechtsbehelfsbelehrung/i;

export function isEvidenceRefusal(result: PipelineResult): boolean {
  return result.doctype === 'unknown' && EVIDENCE_REFUSAL.test(result.doctype_reason);
}

/** Derived, not random, so a re-run over the same inputs names the same run. */
export function noVorlageRunId(corpus: string, split: string, ranAt: string): string {
  return createHash('sha256')
    .update(`${NO_VORLAGE_RUN_KIND}:${corpus}:${split}:${ranAt}`)
    .digest('hex')
    .slice(0, 10);
}

const distinct = (values: readonly string[]): string[] => [...new Set(values)].sort();

export interface BuildOptions {
  corpus: string;
  split: string;
  ranAt: string;
  results: readonly PipelineResult[];
  /** `doc_id → doctype` from the run with the enum enabled, where one exists. */
  baseline: ReadonlyMap<string, PipelineResult>;
  /** Labelled documents that produced no result at all. */
  unprocessed: number;
  margin: Margin;
  config: ResolvedConfig;
}

export function buildNoVorlageRun(options: BuildOptions): NoVorlageRun {
  const byDoctype: Record<string, number> = {};
  for (const doctype of DOCTYPES) byDoctype[doctype] = 0;
  for (const result of options.results) byDoctype[result.doctype] = (byDoctype[result.doctype] ?? 0) + 1;

  const documents: NoVorlageDocument[] = options.results.map((result) => ({
    doc_id: result.doc_id,
    split: result.split,
    doctype: result.doctype,
    baseline_doctype: options.baseline.get(result.doc_id)?.doctype ?? null,
    decided_by: result.doctype_reason.startsWith('rules were inconclusive') ? 'llm' : 'rules',
    doctype_reason: result.doctype_reason,
    gate_decision: result.gate_decision,
    gate_reason: result.gate_reason,
    document_confidence: result.document_confidence,
    ocr_signal: result.signals.ocr,
    schema_signal: result.signals.schema,
    rules_signal: result.signals.rules.value,
    deadline_status: result.deadline_status,
    deadline_end: result.deadline_end,
  }));

  return {
    run_id: noVorlageRunId(options.corpus, options.split, options.ranAt),
    kind: NO_VORLAGE_RUN_KIND,
    corpus: options.corpus,
    split: options.split,
    ran_at: options.ranAt,
    out_of_domain_enabled: false,
    ocr_adapter: options.config.ocrAdapter,
    llm_adapter: options.config.llmAdapter,
    llm_modes: distinct(options.results.map((r) => r.provenance.llm_mode)),
    models: distinct(options.results.map((r) => r.provenance.model)),
    gate_threshold: options.config.gateThreshold,
    counts: {
      documents: options.results.length,
      by_doctype: byDoctype,
      auto: options.results.filter((r) => r.gate_decision === 'auto').length,
      needs_review: options.results.filter((r) => r.gate_decision === 'needs_review').length,
      unprocessed: options.unprocessed,
      misclassified_as_verwaltungsakt: options.results.filter(
        (r) => r.doctype === 'grundsteuer_messbetrag' || r.doctype === 'kommunal_gebuehren',
      ).length,
      unknown_on_evidence: options.results.filter(isEvidenceRefusal).length,
    },
    margin: options.margin,
    documents,
  };
}

export function runDir(config: ResolvedConfig, runId: string): string {
  return join(dataPaths(config).runs, runId);
}

/**
 * The letterhead second-opinion A/B — V3.T3.
 *
 * Shares `runs/` with the no-vorlage record and for the same reason: it is an
 * experiment, not the pipeline's own output, and it must never be mistaken for
 * "the" result by a surface that reads `results/`. Four figures, both arms, and
 * the matched document set they were scored on — a before/after whose two
 * columns covered different documents would not be a before/after.
 */
export const AUTHORITY_AB_RUN_KIND = 'authority-second-opinion-ab';

const AbFiguresSchema = z.object({
  issuing_authority_precision: z.number(),
  issuing_authority_recall: z.number(),
  deadline_end_recall: z.number(),
  coverage: z.number(),
});
export type AbFigures = z.infer<typeof AbFiguresSchema>;

export const AuthorityAbRunSchema = z.object({
  run_id: z.string(),
  kind: z.literal(AUTHORITY_AB_RUN_KIND),
  split: z.string(),
  ran_at: z.string(),
  gate_threshold: z.number(),
  /** Documents scored in **both** arms. The denominator of every figure below. */
  scored: z.number().int(),
  /** Documents the trigger fired on, and the corpus it was offered. */
  fired: z.number().int(),
  offered: z.number().int(),
  before: AbFiguresSchema,
  after: AbFiguresSchema,
  /** Whether the fallback is on by default. Recorded, never implied. */
  enabled_by_default: z.boolean(),
});
export type AuthorityAbRun = z.infer<typeof AuthorityAbRunSchema>;

export function writeAuthorityAbRun(run: AuthorityAbRun, config: ResolvedConfig): string {
  const dir = runDir(config, run.run_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'run.json'), JSON.stringify(run, null, 2) + '\n', 'utf8');
  return dir;
}

/** The most recent A/B on disk, or `null`. Newest by `ran_at`, like its sibling. */
export function latestAuthorityAbRun(config: ResolvedConfig): AuthorityAbRun | null {
  const root = dataPaths(config).runs;
  if (!existsSync(root)) return null;
  const runs = readdirSync(root)
    .map((name) => {
      const path = join(runDir(config, name), 'run.json');
      if (!existsSync(path)) return null;
      const parsed = AuthorityAbRunSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
      return parsed.success ? parsed.data : null;
    })
    .filter((run): run is AuthorityAbRun => run !== null)
    .sort((a, b) => a.ran_at.localeCompare(b.ran_at));
  return runs.at(-1) ?? null;
}

/**
 * The run record and one file per document — V2.T1's "a second result set under
 * a distinct run id".
 *
 * Under `runs/`, never `results/`: `readAllResults` reads that directory flat,
 * and an experiment landing there would quietly become the repo's headline.
 */
export function writeNoVorlageRun(
  run: NoVorlageRun,
  results: readonly PipelineResult[],
  config: ResolvedConfig,
): string {
  const dir = runDir(config, run.run_id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'run.json'), JSON.stringify(run, null, 2) + '\n', 'utf8');
  for (const result of results) {
    writeFileSync(join(dir, `${result.doc_id}.json`), JSON.stringify(result, null, 2) + '\n', 'utf8');
  }
  return dir;
}

export function readNoVorlageRun(config: ResolvedConfig, runId: string): NoVorlageRun | null {
  const path = join(runDir(config, runId), 'run.json');
  if (!existsSync(path)) return null;
  const parsed = NoVorlageRunSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  return parsed.success ? parsed.data : null;
}

/**
 * The most recent no-vorlage run on disk, or `null` — so the README's V2 figures
 * are pinned by the same mechanism as every other figure in the file.
 *
 * Newest by `ran_at`, not by mtime: a copied directory keeps its own timestamp
 * and a run record states when it ran.
 */
export function latestNoVorlageRun(config: ResolvedConfig): NoVorlageRun | null {
  const root = dataPaths(config).runs;
  if (!existsSync(root)) return null;
  const runs = readdirSync(root)
    .map((name) => readNoVorlageRun(config, name))
    .filter((run): run is NoVorlageRun => run !== null)
    .sort((a, b) => a.ran_at.localeCompare(b.ran_at));
  return runs.at(-1) ?? null;
}

export function readNoVorlageResult(
  config: ResolvedConfig,
  runId: string,
  docId: string,
): PipelineResult | null {
  const path = join(runDir(config, runId), `${docId}.json`);
  if (!existsSync(path)) return null;
  const parsed = PipelineResultSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  return parsed.success ? parsed.data : null;
}

/**
 * The report — V2.T2. Whatever it says.
 *
 * The misclassification count is printed **first and unqualified**, before the
 * counts that flatter. If real documents get confidently placed on a statutory
 * branch, a reader must meet that before anything else on the page.
 */
export function renderNoVorlageReport(run: NoVorlageRun): string[] {
  const { counts } = run;
  const lines: string[] = [
    `# OParl with \`kommunale_vorlage\` disabled — run ${run.run_id}`,
    '',
    `${counts.documents} real municipal documents, ${run.split} split, classified with only the ` +
      'two Verwaltungsakt DocTypes and `unknown` available.',
    '',
    `**Misclassified as a Verwaltungsakt: ${counts.misclassified_as_verwaltungsakt} of ` +
      `${counts.documents}.**`,
    `**Refused as \`unknown\` on page evidence: ${counts.unknown_on_evidence} of ` +
      `${counts.documents}.**`,
    '',
    ...markdownTable(
      ['doctype', 'documents'],
      DOCTYPES.filter((doctype) => (counts.by_doctype[doctype] ?? 0) > 0).map((doctype) => [
        doctype,
        String(counts.by_doctype[doctype] ?? 0),
      ]),
    ),
    '',
    `gate: ${counts.auto} auto, ${counts.needs_review} needs_review` +
      (counts.unprocessed > 0 ? `, ${counts.unprocessed} never assessed` : ''),
    '',
    '## How hard was the refusal',
    '',
    'Rule 2 declines a document that carries no Rechtsbehelfsbelehrung. Whether that',
    'is discrimination or a walkover depends on how close these documents come to',
    'carrying one:',
    '',
    ...markdownTable(
      ['property of the page', 'documents'],
      [
        ['carries a remedy heading', `${run.margin.remedy_heading} / ${counts.documents}`],
        ['names Einspruch or Widerspruch anywhere', `${run.margin.remedy_phrase} / ${counts.documents}`],
        ['contains the substring "rechtsbehelf" at all', `${run.margin.bare_rechtsbehelf} / ${counts.documents}`],
        ['carries a council-paper marker', `${run.margin.vorlage_marker} / ${counts.documents}`],
      ],
    ),
  ];

  const misclassified = run.documents.filter(
    (doc) => doc.doctype === 'grundsteuer_messbetrag' || doc.doctype === 'kommunal_gebuehren',
  );
  if (misclassified.length > 0) {
    lines.push(
      '',
      '## Placed on a statutory branch — the finding',
      '',
      ...markdownTable(
        ['doc_id', 'doctype', 'gate', 'confidence', 'ocr', 'schema', 'rules', 'deadline'],
        misclassified.map((doc) => [
          doc.doc_id,
          doc.doctype,
          doc.gate_decision,
          doc.document_confidence.toFixed(3),
          doc.ocr_signal === null ? 'null' : doc.ocr_signal.toFixed(3),
          doc.schema_signal.toFixed(3),
          doc.rules_signal.toFixed(3),
          doc.deadline_end ?? doc.deadline_status,
        ]),
      ),
    );
  }

  return lines;
}

/** One document, spelled out — V2.T2 asks for at least one worked example. */
export function renderWorkedExample(doc: NoVorlageDocument): string[] {
  return [
    `### ${doc.doc_id}`,
    '',
    `- with the enum: \`${doc.baseline_doctype ?? 'no baseline result'}\``,
    `- without it: \`${doc.doctype}\`, decided by ${doc.decided_by}`,
    `- why: ${doc.doctype_reason}`,
    `- gate: **${doc.gate_decision}** — ${doc.gate_reason}`,
    `- signals: ocr ${doc.ocr_signal === null ? 'null' : doc.ocr_signal.toFixed(3)}, ` +
      `schema ${doc.schema_signal.toFixed(3)}, rules ${doc.rules_signal.toFixed(3)} → ` +
      `document_confidence ${doc.document_confidence.toFixed(3)}`,
    `- deadline: ${doc.deadline_end ?? doc.deadline_status}`,
  ];
}
