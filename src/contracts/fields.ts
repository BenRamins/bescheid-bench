import { z } from 'zod';
import { fromGerman, isIsoDate, type IsoDate } from '../rules/dates.ts';

/**
 * The extraction contract — F5 spec rules 3, 4 and 5.
 *
 * `RAW_FIELDS` is the single source: the JSON Schema handed to the model for
 * constrained decoding is generated from it, and the zod validation of whatever
 * comes back runs against it. One declaration, two derivations, so the two
 * layers cannot drift.
 */

export const FIELD_NAMES = ['issuing_authority', 'aktenzeichen', 'bescheid_date'] as const;
export type FieldName = (typeof FIELD_NAMES)[number];

/**
 * The longest a field value may be.
 *
 * Real Bescheid values are well under 100 characters. The bound exists because
 * the model's answer is attacker-influenced on a real corpus — a document
 * carrying an injected instruction can make it emit an arbitrarily long
 * `issuing_authority`, which is written verbatim into the result file and
 * printed by `pnpm explain`. Nothing breaks without the bound; the run just
 * degrades in a way nobody attributes to the document. Flows into the
 * constrained-decoding schema too, so the adapter enforces it as well.
 */
export const MAX_FIELD_LENGTH = 512;

/** What the model is asked for: three strings, verbatim from the page. */
export const RAW_FIELDS = z.object({
  issuing_authority: z
    .string()
    .max(MAX_FIELD_LENGTH)
    .describe('Die erlassende Behörde wie im Briefkopf gedruckt, inklusive Abteilung.'),
  aktenzeichen: z
    .string()
    .max(MAX_FIELD_LENGTH)
    .describe('Das Aktenzeichen buchstabengetreu, mit den Trennzeichen des Dokuments.'),
  bescheid_date: z
    .string()
    .max(MAX_FIELD_LENGTH)
    .describe('Das Bescheiddatum neben dem Briefkopf, niemals ein Fälligkeitsdatum.'),
});

export type RawFields = z.infer<typeof RAW_FIELDS>;

/** The JSON Schema sent to the adapter, generated from the same declaration. */
export const FIELDS_JSON_SCHEMA = z.toJSONSchema(RAW_FIELDS) as Record<string, unknown>;

/**
 * Normalise a Bescheiddatum to ISO. Returns `null` for anything that is not a
 * date — spec rule 5 rejects, it never coerces, because a coerced date silently
 * moves a statutory deadline.
 */
export function normaliseBescheidDate(value: string): IsoDate | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (isIsoDate(trimmed)) return trimmed;
  return fromGerman(trimmed);
}

/**
 * `FieldsSchema` — the validation every model answer must survive.
 *
 * A **`SchemaViolation` is malformed output**, not an unsuccessful reading. A
 * missing key, a wrong type, or a `bescheid_date` that is not a date are
 * violations: the answer does not fit the contract and nothing downstream can
 * use it.
 *
 * An **empty string is a valid answer meaning "not on this page"** — it is what
 * `prompts/extract.v2.md` explicitly asks for when a value is absent, and
 * rejecting it here would make the prompt and the schema contradict each other.
 * An empty value is caught where it belongs: it scores zero confidence, the
 * deadline engine refuses to resolve without an authority, and the gate holds
 * the document with a named reason. That is what the three separable signals are
 * for — a document the pipeline could not read is a *reportable outcome*, not an
 * absent row.
 */
export const FieldsSchema = RAW_FIELDS.superRefine((fields, ctx) => {
  if (fields.bescheid_date.trim() !== '' && normaliseBescheidDate(fields.bescheid_date) === null) {
    ctx.addIssue({
      code: 'custom',
      path: ['bescheid_date'],
      message:
        `"${fields.bescheid_date}" is not a date. A Bescheiddatum is rejected rather than ` +
        'coerced, because a coerced date moves a statutory deadline without anyone noticing',
    });
  }
});

/** Where in the page text a value is supported — F5 spec rule 4. */
export const SourceSpanSchema = z.object({
  start: z.number().int().min(0),
  end: z.number().int().min(0),
});

/** The locally-executed engines a field's text can have come from — V3.T2. */
export const FIELD_SOURCE_ENGINES = ['text_layer', 'tesseract', 'vlm'] as const;
export type FieldSourceEngine = (typeof FIELD_SOURCE_ENGINES)[number];

export const ExtractedFieldSchema = z.object({
  value: z.string(),
  confidence: z.number().min(0).max(1),
  /** Null when the value is not literally present in the page text. */
  source_span: SourceSpanSchema.nullable(),
  /**
   * Which engine read the text this value came from — V3.T2.
   *
   * Per field rather than per document, because the selective second opinion
   * makes them differ: two fields can come from tesseract's reading of the page
   * while `issuing_authority` comes from the vision model's reading of the
   * letterhead alone. A document-level marker would say something false about
   * two of the three.
   *
   * **Optional, and absence means "written before V3"** — the result files on
   * disk predate this field, and invalidating every one of them would take every
   * published metric with it for a reason unrelated to what changed. Everything
   * written from V3 onward carries it; `pipeline.ts` sets it on every path.
   */
  source_engine: z.enum(FIELD_SOURCE_ENGINES).optional(),
  /**
   * The OCR confidence behind *this field's* text, or `null` where the engine
   * that read it reports none — V3.T2.
   *
   * The vision model reports no confidence (R9a.T3) and none is invented here.
   * A `null` propagates: `ocrConfidenceForFields` makes the whole document's
   * `signals.ocr` unavailable, the combiner treats unavailable as un-gateable,
   * and the document is held. That is the intended cost. Recovering a value the
   * page barely carries is worth a review; claiming a confidence nobody measured
   * is not.
   */
  ocr_confidence: z.number().min(0).max(1).nullable().optional(),
});

export const ExtractedFieldsSchema = z.object({
  issuing_authority: ExtractedFieldSchema,
  aktenzeichen: ExtractedFieldSchema,
  bescheid_date: ExtractedFieldSchema,
});

export type SourceSpan = z.infer<typeof SourceSpanSchema>;
export type ExtractedField = z.infer<typeof ExtractedFieldSchema>;
export type ExtractedFields = z.infer<typeof ExtractedFieldsSchema>;
