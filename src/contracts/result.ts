import { z } from 'zod';
import { DocIdSchema } from './doc-id.ts';
import { DOCTYPES } from './doctype.ts';
import { ExtractedFieldsSchema } from './fields.ts';
import { CheckSchema } from '../rules/checks.ts';
import { SignalsSchema } from '../confidence/signals.ts';
import { GATE_DECISIONS } from '../gate/gate.ts';

/**
 * `$DATA_DIR/results/<doc_id>.json` — one document's journey through the
 * pipeline, written once and read by every later stage.
 *
 * The provenance block is not decoration. A result that does not say which
 * adapter, which mode, which model and which prompt version produced it cannot
 * be compared against a result from another run, and the whole point of this
 * project is that its numbers are comparable.
 *
 * Sections arrive with their stories: `deadline` with F6, `checks`, `signals`
 * and the gate with F7. They are nullable until then rather than absent, so the
 * shape a reader sees is the shape the pipeline is aiming at.
 */

export const ProvenanceSchema = z.object({
  ocr_adapter: z.string(),
  /** Every member is a locally-executed engine — run-2 locked decision 9. */
  ocr_source: z.enum(['text_layer', 'tesseract', 'vlm', 'none']),
  /** `null` where the engine reports none — never a synthesised stand-in. R9a.T3. */
  ocr_confidence: z.number().min(0).max(1).nullable(),
  llm_adapter: z.string(),
  /** `ollama`, `fixture:recorded` or `fixture:derived` — never blurred. */
  llm_mode: z.string(),
  model: z.string(),
  /**
   * The base URL that answered — R0.T5.
   *
   * `model` says which weights; this says which of the several servers that may
   * be holding those weights was asked. Both are needed for a result to stay
   * auditable, because the ports here are reassigned on every restart: a result
   * naming only the model cannot be traced back to an endpoint that no longer
   * exists at that address. `null` where nothing was consulted at all.
   */
  endpoint: z.string().nullable(),
  prompt_version: z.string(),
  /** True when the model's first answer failed and a repair was needed. */
  repaired: z.boolean(),
});

export const DeadlineStepSchema = z.object({
  n: z.number().int().positive(),
  rule: z.string().min(1),
  provision: z.string().min(1),
  output: z.string().min(1),
});

export const PipelineResultSchema = z.object({
  doc_id: DocIdSchema,
  sha256: z.string(),
  split: z.enum(['dev', 'test']),
  tier: z.string(),
  doctype: z.enum(DOCTYPES),
  doctype_reason: z.string().min(1),
  fields: ExtractedFieldsSchema.nullable(),

  // The derived deadline — F6. Flat on the result, as the spec's Data line and
  // the build plan's verifications read it.
  deadline_end: z.string().nullable(),
  deadline_status: z.enum(['resolved', 'unresolved']),
  rule_applied: z.string(),
  service_assumption: z.literal('ordinary_post'),
  service_date: z.string().nullable(),
  steps: z.array(DeadlineStepSchema),
  bundesland: z.string().nullable(),
  unresolved_reason: z.string().nullable(),

  // The rule checks — F7.S1. Each carries {name, passed, reason}; none of them
  // writes a blended value.
  checks: z.array(CheckSchema),

  // The three separable signals and the gate — F7.S2. `document_confidence` is
  // their minimum and is assigned in exactly one place: src/confidence/combine.ts.
  signals: SignalsSchema,
  document_confidence: z.number().min(0).max(1),
  gate_decision: z.enum(GATE_DECISIONS),
  gate_reason: z.string().min(1),
  gate_threshold: z.number().min(0).max(1),

  provenance: ProvenanceSchema,
  extracted_at: z.string(),
});

export type DeadlineStepRecord = z.infer<typeof DeadlineStepSchema>;
export type Provenance = z.infer<typeof ProvenanceSchema>;
export type PipelineResult = z.infer<typeof PipelineResultSchema>;
