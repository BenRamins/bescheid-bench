import { z } from 'zod';
import { DocIdSchema } from '../contracts/doc-id.ts';
import type { ExtractedFields } from '../contracts/fields.ts';
import type { PipelineResult } from '../contracts/result.ts';
import { renderPrompt } from '../extract/prompt.ts';
import { LlmUnavailable, type JsonSchema, type LlmAdapter } from '../llm/types.ts';
import { oneLine } from '../meta/cli.ts';
import { isIsoDate, toGerman } from '../rules/dates.ts';
import { remedyForRuleApplied } from '../rules/deadline.ts';

/**
 * The generation stage — summary, action items, and a client email draft.
 * The only output that is text rather than a number.That difference decides 
 * everything about how this module is shaped:
 *
 * - **It runs downstream of the gate, never beside it.** A document the gate
 *   held is not generated for at all — see `generateForResult`'s first branch
 *   and `GenerationOutcome`. Producing a fluent client email about a document
 *   the pipeline could not read is the single worst thing this repo could ship.
 * - **It writes nothing into `PipelineResult`.** Generated text lives in its own
 *   store (`src/generate/store.ts`) under its own directory, so no existing
 *   metric, result file or seal moves because generation exists.
 * - **It is not measured against ground truth, and nothing here pretends
 *   otherwise.** There is no labelled "correct summary" for any document in any
 *   of this repo's three corpora. What exists instead is a rubric —
 *   `src/eval/rubric.ts` — which counts four properties of the produced text
 *   and says plainly that it is counting properties, not scoring answers.
 */

export const GENERATE_PROMPT_VERSION = 'generate.v2';

export const REPAIR_PREFIX =
  'Deine vorherige Antwort war nicht gültig. Korrigiere genau die folgenden Punkte und ' +
  'antworte erneut ausschliesslich mit JSON nach dem Schema:';

/**
 * Bounds on what the model may return.
 *
 * Same reasoning as `MAX_FIELD_LENGTH` in `src/contracts/fields.ts`: on a real
 * corpus the model's answer is attacker-influenced, and this text is written to
 * disk and rendered into a README. Generous enough that no honest answer is
 * clipped, small enough that a runaway one is refused rather than stored.
 */
export const MAX_SUMMARY_LENGTH = 2000;
export const MAX_ACTION_ITEM_LENGTH = 400;
export const MAX_ACTION_ITEMS = 8;
export const MAX_DRAFT_LENGTH = 8000;

/** What the model is asked for. Three parts, no metadata — that is ours to add. */
export const GENERATION_ANSWER = z.object({
  summary: z
    .string()
    .min(1)
    .max(MAX_SUMMARY_LENGTH)
    .describe('Zusammenfassung des Bescheids in einfacher Sprache, vier bis sechs Sätze.'),
  action_items: z
    .array(z.string().min(1).max(MAX_ACTION_ITEM_LENGTH))
    .min(1)
    .max(MAX_ACTION_ITEMS)
    .describe('Konkrete nächste Schritte, je ein Satz, der Schritt mit der Frist zuerst.'),
  draft_body: z
    .string()
    .min(1)
    .max(MAX_DRAFT_LENGTH)
    .describe('Fliesstext einer E-Mail an die Mandantschaft, ohne Betreffzeile.'),
});

export type GenerationAnswer = z.infer<typeof GENERATION_ANSWER>;

/**
 * Strip every `minLength` and `maxLength`, at any depth.
 *
 * Exported so its behaviour is asserted directly rather than only through the
 * schema it produces.
 */
export function withoutLengthBounds(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutLengthBounds);
  if (typeof schema !== 'object' || schema === null) return schema;
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => key !== 'minLength' && key !== 'maxLength')
      .map(([key, value]) => [key, withoutLengthBounds(value)]),
  );
}

/**
 * The schema handed to the adapter for constrained decoding.
 *
 * Derived from `GENERATION_ANSWER` — one declaration, as everywhere else in
 * this repo — and then stripped of its length bounds, because llama.cpp
 * compiles a JSON Schema to a GBNF grammar by *expanding* a length bound into
 * that many alternatives. Measured against `llama-server` on this host, with
 * everything else held constant: `maxLength: 512` compiled in 1.3 s,
 * `maxLength: 1024` in 0.7 s, `maxLength: 1536` had not finished after 180 s,
 * and `maxLength: 2048` upwards was refused outright with "couldn't compile a
 * tool-calling grammar". `minItems`/`maxItems` on the action list compile
 * fine and are kept.
 *
 * A client email does not fit in 1024 characters, so the bound cannot live in
 * the grammar. It still lives in `GENERATION_ANSWER`, which is the layer that
 * has always enforced it — the same division `src/contracts/fields.ts` draws
 * between the schema a model decodes under and the schema its answer must
 * survive, and the reason `SchemaViolation` exists at all: a grammar can force
 * well-formed JSON without forcing an acceptable one.
 *
 * The cost is precise and reportable rather than hidden. An over-long answer is
 * no longer impossible, it is *refused* — the document lands in `failed` with
 * the zod issue as its reason, and nothing is written. Truncating instead would
 * store a client email that stops mid-sentence, which is the worse of the two.
 */
export const GENERATION_JSON_SCHEMA = withoutLengthBounds(
  z.toJSONSchema(GENERATION_ANSWER),
) as JsonSchema;

/**
 * One generated document, as it is stored.
 *
 * The `extracted` block is a copy, not a reference, and that is the point: the
 * rubric and any later reader can check what the draft says against what the
 * pipeline established, without re-opening a page or re-running an extractor.
 * `gate_decision` is a literal because there is no other value a stored
 * generation can carry — a held document never reaches this shape at all.
 */
export const GeneratedDocumentSchema = z.object({
  doc_id: DocIdSchema,
  split: z.enum(['dev', 'test']),
  doctype: z.string(),
  summary: z.string().min(1),
  action_items: z.array(z.string().min(1)).min(1),
  draft_reply: z.string().min(1),
  extracted: z.object({
    issuing_authority: z.string(),
    aktenzeichen: z.string(),
    bescheid_date: z.string(),
  }),
  deadline_end: z.string(),
  rule_applied: z.string(),
  gate_decision: z.literal('auto'),
  document_confidence: z.number().min(0).max(1),
  prompt_version: z.string(),
  llm_mode: z.string(),
  model: z.string(),
  endpoint: z.string().nullable(),
  repaired: z.boolean(),
  generated_at: z.string(),
});

export type GeneratedDocument = z.infer<typeof GeneratedDocumentSchema>;

/**
 * What happened to one document.
 *
 * Three cases, and the two that are not `generated` carry **no `summary` key at
 * all** — not an empty one. An empty summary is a value, and a value gets
 * rendered, counted and eventually quoted; absence is the only shape that
 * cannot be mistaken for output. The distinction between `skipped` and `failed`
 * is the same one `ProcessOutcome` draws between a `SchemaViolation` and an
 * `LlmUnavailable`: one is a statement about the document, the other about the
 * machine, and a report that folds them together is lying about both.
 */
export type GenerationOutcome =
  | { status: 'generated'; document: GeneratedDocument }
  | { status: 'skipped'; doc_id: string; reason: string }
  | { status: 'failed'; doc_id: string; reason: string };

/**
 * The subject line, composed here rather than by the model.
 *
 * Both values are `result.fields`, verbatim — the same strings the extractor
 * produced, the same strings `golden/match.ts` grades. Nothing in this module
 * re-reads them off the page, re-derives them, or reformats them: a
 * `bescheid_date` normalised to ISO by `extract.ts` appears here as ISO, because
 * "as extracted" is what the draft is required to carry and prettifying it would
 * make the draft say something the result file does not.
 */
export function subjectLine(fields: ExtractedFields): string {
  return (
    `Betreff: Bescheid vom ${fields.bescheid_date.value}, ` +
    `Aktenzeichen ${fields.aktenzeichen.value}`
  );
}

/** The stored draft: our subject line, then the model's body. */
export function composeDraft(body: string, fields: ExtractedFields): string {
  return `${subjectLine(fields)}\n\n${body.trim()}\n`;
}

/**
 * The facts block the prompt reasons from, plus the page text.
 *
 * Assembled into the single `{{DOCUMENT}}` slot because `renderPrompt` takes one
 * string, and kept in this order because the prompt tells the model that FAKTEN
 * wins over the page on a disagreement — the page text is OCR output and the
 * facts have already been through the schema, the checks and the gate.
 *
 * `Statthafter Rechtsbehelf` was added with `generate.v2`. Under v1 the model
 * saw `Angewandte Regel` and was left to infer the remedy from it, which it got
 * wrong on two of five tax notices — an `Einspruch` reported as a `Widerspruch`.
 * The value is `remedyForRuleApplied(result.rule_applied)`, so it is derived
 * from the pipeline's own statement of which branch applied rather than from
 * anything read off the page. When no single remedy follows from the rule the
 * line is emitted empty, the same way an unextracted authority is: absent facts
 * are shown absent, never filled in.
 */
export function buildGenerationInput(result: PipelineResult, pageText: string): string {
  const fields = result.fields;
  const german = result.deadline_end !== null && isIsoDate(result.deadline_end)
    ? toGerman(result.deadline_end)
    : (result.deadline_end ?? '');
  return [
    'FAKTEN (geprüft, verbindlich):',
    `- Behörde: ${fields?.issuing_authority.value ?? ''}`,
    `- Dokumentart: ${result.doctype}`,
    `- Fristende: ${german}`,
    `- Angewandte Regel: ${result.rule_applied}`,
    `- Statthafter Rechtsbehelf: ${remedyForRuleApplied(result.rule_applied) ?? ''}`,
    `- Zustellung angenommen als: ${result.service_assumption}`,
    '',
    'SEITENTEXT (OCR, kann Lesefehler enthalten):',
    pageText,
  ].join('\n');
}

function issuesOf(error: { issues: { path: PropertyKey[]; message: string }[] }): string[] {
  return error.issues.map(
    (issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
  );
}

export interface GenerateOptions {
  adapter: LlmAdapter;
  /** The OCR text of the page. Never used to source a field — only as context. */
  pageText: string;
  /** Injected by tests so a stored record is byte-stable. */
  now?: () => string;
}

/**
 * Generate for one result, or say why not.
 *
 * The three refusals in front of the model call are ordered from the most
 * general to the most specific, and all three are reachable in principle even
 * though the gate makes the last two nearly impossible in practice: a held
 * document has no draft, a document with no fields has nothing to put in a
 * subject line, and a document with no resolved deadline has nothing to tell a
 * client. Keeping them as explicit branches rather than assertions means a
 * future change to the gate degrades this into a skipped document with a stated
 * reason, instead of into a confident email about a date nobody derived.
 */
export async function generateForResult(
  result: PipelineResult,
  options: GenerateOptions,
): Promise<GenerationOutcome> {
  if (result.gate_decision !== 'auto') {
    return {
      status: 'skipped',
      doc_id: result.doc_id,
      reason: `the gate held this document for review — ${oneLine(result.gate_reason)}`,
    };
  }
  if (result.fields === null) {
    return {
      status: 'skipped',
      doc_id: result.doc_id,
      reason: 'the document has no extracted fields, so there is nothing to write a draft about',
    };
  }
  if (result.deadline_status !== 'resolved' || result.deadline_end === null) {
    return {
      status: 'skipped',
      doc_id: result.doc_id,
      reason:
        'no deadline was resolved for this document, and a client email whose whole purpose ' +
        'is to name a date must not be written without one',
    };
  }

  const fields = result.fields;
  const prompt = renderPrompt(
    GENERATE_PROMPT_VERSION,
    buildGenerationInput(result, options.pageText),
  );

  let completion;
  try {
    completion = await options.adapter.complete(prompt, GENERATION_JSON_SCHEMA);
    let parsed = GENERATION_ANSWER.safeParse(completion.value);
    let repaired = completion.repaired;

    // One repair retry, the same budget `extractFields` allows and for the same
    // reason: local models are weak at holding a schema, and a model that cannot
    // answer it twice will not answer it on the fifth attempt.
    if (!parsed.success) {
      const bullets = issuesOf(parsed.error)
        .map((issue) => `- ${issue}`)
        .join('\n');
      const repairPrompt =
        `${prompt}\n\n${REPAIR_PREFIX}\n${bullets}\n` +
        `Deine vorherige Antwort war:\n${JSON.stringify(completion.value)}\n`;
      completion = await options.adapter.complete(repairPrompt, GENERATION_JSON_SCHEMA);
      parsed = GENERATION_ANSWER.safeParse(completion.value);
      repaired = true;

      if (!parsed.success) {
        return {
          status: 'failed',
          doc_id: result.doc_id,
          reason: `no schema-valid generation after one repair retry: ${issuesOf(parsed.error).join('; ')}`,
        };
      }
    }

    const answer = parsed.data;
    return {
      status: 'generated',
      document: {
        doc_id: result.doc_id,
        split: result.split,
        doctype: result.doctype,
        summary: answer.summary.trim(),
        action_items: answer.action_items.map((item) => item.trim()).filter((item) => item !== ''),
        draft_reply: composeDraft(answer.draft_body, fields),
        extracted: {
          issuing_authority: fields.issuing_authority.value,
          aktenzeichen: fields.aktenzeichen.value,
          bescheid_date: fields.bescheid_date.value,
        },
        deadline_end: result.deadline_end,
        rule_applied: result.rule_applied,
        gate_decision: 'auto',
        document_confidence: result.document_confidence,
        prompt_version: GENERATE_PROMPT_VERSION,
        llm_mode: completion.mode,
        model: completion.model,
        endpoint: completion.endpoint ?? null,
        repaired,
        generated_at: (options.now ?? (() => new Date().toISOString()))(),
      },
    };
  } catch (error) {
    // An unreachable model costs this document, not the run — the same rule
    // `processDocument` follows. Nothing is written and the count says so.
    if (error instanceof LlmUnavailable) {
      return {
        status: 'failed',
        doc_id: result.doc_id,
        reason: `LlmUnavailable: ${error.message}`,
      };
    }
    throw error;
  }
}
