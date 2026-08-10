import {
  FIELDS_JSON_SCHEMA,
  FieldsSchema,
  normaliseBescheidDate,
  type ExtractedField,
  type ExtractedFields,
  type RawFields,
} from '../contracts/fields.ts';
import { confidenceConfig } from '../confidence/config.ts';
import { SchemaViolation, type LlmAdapter } from '../llm/types.ts';
import { ocrConfidence, ocrText, type OcrResult } from '../ocr/types.ts';
import { renderPrompt } from './prompt.ts';

/**
 * Field extraction under a zod-constrained schema — F5 spec rules 3, 4 and 5.
 *
 * The order matters: the model answers, zod validates, and only then does
 * anything get written. A `SchemaViolation` writes no result file at all, which
 * is the difference between a pipeline that fails loudly and one that lets a
 * malformed value flow downstream into a statutory deadline.
 */

export const EXTRACT_PROMPT_VERSION = 'extract.v2';

export const REPAIR_PREFIX =
  'Deine vorherige Antwort war nicht gültig. Korrigiere genau die folgenden Punkte und ' +
  'antworte erneut ausschliesslich mit JSON nach dem Schema:';

/**
 * A value the page does not literally contain may still be right — OCR damage,
 * a line wrap — but nothing on the page backs it up, and the confidence has to
 * say so. See `config/confidence.json`.
 */
export const UNSUPPORTED_VALUE_PENALTY = confidenceConfig().unsupported_value_penalty;

export interface ExtractionOutcome {
  fields: ExtractedFields;
  raw: RawFields;
  mode: string;
  model: string;
  /** The base URL that answered, or undefined for a fixture — R0.T5. */
  endpoint?: string | undefined;
  repaired: boolean;
  prompt_version: string;
}

export interface SpanIndex {
  collapsed: string;
  offsets: number[];
}

/**
 * The whitespace-collapsed copy of a page, plus a map back to its original
 * offsets — what `findSpan`'s fallback path needs, built once.
 *
 * `extractFields` calls this once per document and passes the result to all
 * three `findSpan` calls (`toExtractedField` × 3) via the optional third
 * parameter below, rather than each one rebuilding it — P10. Kept as a
 * separate exported function rather than inlined so a caller with several
 * values to locate against the same page can share one index the same way.
 */
export function buildSpanIndex(text: string): SpanIndex {
  const offsets: number[] = [];
  let collapsed = '';
  let previousWasSpace = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (/\s/.test(char)) {
      if (previousWasSpace) continue;
      previousWasSpace = true;
      offsets.push(i);
      collapsed += ' ';
      continue;
    }
    previousWasSpace = false;
    offsets.push(i);
    collapsed += char;
  }
  return { collapsed, offsets };
}

/**
 * Locate a value in the page text, tolerating whitespace differences.
 *
 * `index` is optional and purely an optimisation: omitting it reproduces
 * exactly today's per-call behaviour (build the collapsed copy fresh), which
 * is load-bearing — `findSpan` is exported and asserted directly, with the
 * two-argument form, four times in `extract.test.ts`.
 */
export function findSpan(
  text: string,
  value: string,
  index?: SpanIndex,
): { start: number; end: number } | null {
  if (value === '') return null;

  const exact = text.indexOf(value);
  if (exact !== -1) return { start: exact, end: exact + value.length };

  // The letterhead may have wrapped, so compare with whitespace collapsed while
  // keeping a map back to the original offsets.
  const { collapsed, offsets } = index ?? buildSpanIndex(text);

  const needle = value.replace(/\s+/g, ' ').trim();
  const at = collapsed.indexOf(needle);
  if (at === -1) return null;
  const start = offsets[at] ?? 0;
  const endIndex = offsets[at + needle.length - 1];
  return { start, end: (endIndex ?? start) + 1 };
}

function toExtractedField(
  value: string,
  text: string,
  baseConfidence: number,
  index?: SpanIndex,
): ExtractedField {
  const span = findSpan(text, value, index);
  const confidence =
    value.trim() === ''
      ? 0
      : span === null
        ? baseConfidence * UNSUPPORTED_VALUE_PENALTY
        : baseConfidence;
  return { value, confidence: Math.min(1, Math.max(0, confidence)), source_span: span };
}

function issuesOf(error: { issues: { path: PropertyKey[]; message: string }[] }): string[] {
  return error.issues.map(
    (issue) => `${issue.path.map(String).join('.') || '(root)'}: ${issue.message}`,
  );
}

/**
 * Extract the three fields. One repair retry on a schema violation, then fail.
 *
 * Local models are weak at holding to a strict schema, so the retry is the
 * difference between a usable pipeline and none — but it is exactly one retry.
 * A model that cannot answer the schema twice is not going to answer it on the
 * fifth attempt, and pretending otherwise would hide the real quality.
 */
export async function extractFields(
  ocr: OcrResult,
  adapter: LlmAdapter,
): Promise<ExtractionOutcome> {
  const text = ocrText(ocr);
  const prompt = renderPrompt(EXTRACT_PROMPT_VERSION, text);

  let completion = await adapter.complete(prompt, FIELDS_JSON_SCHEMA);
  let parsed = FieldsSchema.safeParse(completion.value);
  let repaired = completion.repaired;

  if (!parsed.success) {
    const issues = issuesOf(parsed.error);
    const repairPrompt =
      `${prompt}\n\n${REPAIR_PREFIX}\n${issues.map((issue) => `- ${issue}`).join('\n')}\n` +
      `Deine vorherige Antwort war:\n${JSON.stringify(completion.value)}\n`;

    completion = await adapter.complete(repairPrompt, FIELDS_JSON_SCHEMA);
    parsed = FieldsSchema.safeParse(completion.value);
    repaired = true;

    if (!parsed.success) {
      throw new SchemaViolation(
        `extraction produced no schema-valid fields after one repair retry: ${issuesOf(parsed.error).join('; ')}`,
        issuesOf(parsed.error),
        completion.value,
      );
    }
  }

  const raw = parsed.data;
  // `null` where the engine reports no confidence (the VLM arm — R9a.T3). Field
  // confidence then measures *support alone*: whether the page literally carries
  // the value the model returned. 1 is the neutral element for that product, not
  // a claim that the scan was read perfectly — the scan's confidence is
  // unavailable, `signals.ocr` is null, and the gate holds the document on those
  // grounds regardless of what these three numbers come to.
  const base = ocrConfidence(ocr) ?? 1;
  // Built once and shared across all three fields below — P10. The three
  // values otherwise each pay their own O(page length) collapse pass over the
  // same `text`.
  const spanIndex = buildSpanIndex(text);

  // The date is normalised to ISO for the result, but its span and its
  // confidence are measured against what the page actually printed — a document
  // saying "23.04.2025" fully supports 2025-04-23, and penalising it for not
  // printing ISO would be scoring the format rather than the reading.
  const printedDate = raw.bescheid_date;
  const dateSupport = toExtractedField(printedDate, text, base, spanIndex);

  const fields: ExtractedFields = {
    issuing_authority: toExtractedField(raw.issuing_authority, text, base, spanIndex),
    aktenzeichen: toExtractedField(raw.aktenzeichen, text, base, spanIndex),
    bescheid_date: {
      value: normaliseBescheidDate(printedDate) ?? printedDate,
      confidence: dateSupport.confidence,
      source_span: dateSupport.source_span,
    },
  };

  return {
    fields,
    raw,
    mode: completion.mode,
    model: completion.model,
    endpoint: completion.endpoint,
    repaired,
    prompt_version: EXTRACT_PROMPT_VERSION,
  };
}
