import { z } from 'zod';
import { MAX_FIELD_LENGTH, type ExtractedField } from '../contracts/fields.ts';
import type { LlmAdapter } from '../llm/types.ts';
import { UNSUPPORTED_VALUE_PENALTY, findSpan } from './extract.ts';
import { renderPrompt } from './prompt.ts';

/**
 * The one-field extraction behind the selective second opinion — V3.T1.
 *
 * `extractFields` reads a whole document and answers three fields. This reads a
 * letterhead transcription and answers one, under its own prompt version, so a
 * value produced this way is traceable to the prompt that produced it.
 *
 * A schema violation here is **not** a `SchemaViolation` for the document. The
 * second opinion is a fallback: if it cannot answer, the caller keeps
 * tesseract's reading, its confidence and its spans, and the document proceeds
 * exactly as it would have before V3. A fallback that can fail the run is worse
 * than the failure it exists to repair.
 */

export const AUTHORITY_PROMPT_VERSION = 'authority.v1';

const AuthorityAnswerSchema = z.object({
  issuing_authority: z.string().max(MAX_FIELD_LENGTH),
});

export const AUTHORITY_JSON_SCHEMA = z.toJSONSchema(AuthorityAnswerSchema) as Record<
  string,
  unknown
>;

export interface AuthorityReading {
  value: string;
  prompt_version: string;
  mode: string;
  model: string;
}

/**
 * Ask for the authority, and only the authority, over letterhead text alone.
 *
 * Returns `null` for anything that is not a usable answer — an empty value, a
 * schema violation, an unreachable model. There is deliberately **no repair
 * retry**: `extractFields` has one because without valid fields there is no
 * document, and here there is already a perfectly good tesseract answer to fall
 * back to. A second round trip to improve on a fallback is cost without a case.
 */
export async function extractAuthority(
  letterheadText: string,
  adapter: LlmAdapter,
): Promise<AuthorityReading | null> {
  if (letterheadText.trim() === '') return null;

  const prompt = renderPrompt(AUTHORITY_PROMPT_VERSION, letterheadText);
  const completion = await adapter.complete(prompt, AUTHORITY_JSON_SCHEMA);
  const parsed = AuthorityAnswerSchema.safeParse(completion.value);
  if (!parsed.success) return null;

  const value = parsed.data.issuing_authority.trim();
  if (value === '') return null;

  return {
    value,
    prompt_version: AUTHORITY_PROMPT_VERSION,
    mode: completion.mode,
    model: completion.model,
  };
}

/**
 * The replacement field — V3.T2, and the rule this module exists to enforce.
 *
 * Three properties, none of them negotiable:
 *
 * - **`ocr_confidence: null`.** The vision model reports no confidence and none
 *   is invented. This propagates into `signals.ocr` and holds the document. The
 *   value may be right and the document is still not vouched for.
 * - **`source_engine: 'vlm'`.** Per field, because the other two still come from
 *   tesseract's reading of the same page.
 * - **`source_span: null`.** The span is an offset into the *page* text, and
 *   this value is not in it — that is the whole reason the second opinion ran.
 *   Writing an offset into the letterhead transcription instead would put a
 *   number in a field that documents a different string, and `pnpm explain`
 *   would highlight the wrong characters.
 *
 * `confidence` is measured against the letterhead text the value came from,
 * which is the same rule `extractFields` applies to the page text — support,
 * not certainty. The base is 1 for the same reason it is on the VLM arm there:
 * the scan's confidence is unavailable, so 1 is the neutral element of the
 * product rather than a claim that the scan was read perfectly.
 */
export function vlmSourcedField(value: string, letterheadText: string): ExtractedField {
  const supported = findSpan(letterheadText, value) !== null;
  return {
    value,
    confidence: supported ? 1 : UNSUPPORTED_VALUE_PENALTY,
    source_span: null,
    source_engine: 'vlm',
    ocr_confidence: null,
  };
}
