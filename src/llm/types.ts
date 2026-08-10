/**
 * The LLM contract — F5 spec rule 1.
 *
 * `complete(prompt, jsonSchema)` is the whole surface. Run 1 ships two
 * implementations, `OllamaAdapter` and `FixtureAdapter`; Azure OpenAI becomes a
 * third file behind the same shape in run 2.
 *
 * The completion carries its own provenance rather than just a value. An
 * artefact whose product is the honesty of its numbers cannot have a result file
 * that fails to say which engine produced the fields in it.
 */

export type JsonSchema = Record<string, unknown>;

/**
 * How long a single completion may take before the adapter abandons it — A3.1.
 *
 * **Ten minutes, raised from two.** The old ceiling was corrupting a published
 * metric rather than merely inconveniencing a run: on run E, seven of the 33
 * dev-split documents got no answer inside 120 seconds, extraction raised
 * `LlmUnavailable`, no result file was written, and each one counted as a recall
 * miss. `deadline_end` recall read 0.400 — a figure about one machine's
 * `llama-server`, published on a page whose subject is whether the pipeline can
 * be trusted to decline. A timeout and a refusal are different facts and this
 * repo exists to keep them apart; a ceiling low enough to manufacture the first
 * and have it read as the second is a defect in the instrument.
 *
 * Ten minutes is what `src/ocr/vlm.ts` already allows a locally-served vision
 * model for one page, and for the same reason: a local model on a busy machine
 * is slow, not absent, and the honest way to find out which is to wait.
 *
 * It does **not** make the run unbounded. `CONSECUTIVE_FAILURE_LIMIT` in
 * `src/extract/batch.ts` still stops after three consecutive unreachable
 * documents, so a server that has actually gone away costs thirty minutes at
 * the worst rather than the whole corpus — and it says which documents it never
 * attempted.
 */
export const LLM_TIMEOUT_MS = 600_000;

export interface LlmCompletion {
  value: unknown;
  /** `ollama`, `fixture:recorded`, `fixture:derived`. Recorded on every result. */
  mode: string;
  /** The model name, or the reason there is not one. */
  model: string;
  /**
   * The base URL that answered — R0.T5.
   *
   * `model` alone stopped being enough the moment two models were loaded on two
   * dynamically-assigned ports: a result recorded last week names weights, but
   * not which of several servers holding those weights produced it, and the
   * ports have moved since. Absent where there is no endpoint at all
   * (`FixtureAdapter`), never a placeholder standing in for one.
   */
  endpoint?: string | undefined;
  /** True when the first response failed validation and a repair was needed. */
  repaired: boolean;
}

export interface LlmAdapter {
  readonly name: string;
  complete(prompt: string, jsonSchema: JsonSchema): Promise<LlmCompletion>;
}

/** Raised when model output does not satisfy the schema it was constrained by. */
export class SchemaViolation extends Error {
  override readonly name = 'SchemaViolation';

  constructor(
    message: string,
    readonly issues: string[],
    readonly raw: unknown,
  ) {
    super(message);
  }
}

/** Raised when the configured LLM cannot be reached or refuses to answer. */
export class LlmUnavailable extends Error {
  override readonly name = 'LlmUnavailable';
}

/**
 * Read a model's answer as JSON, tolerating the code fence local models wrap it
 * in even when decoding was constrained by a schema.
 *
 * Shared rather than per-adapter: `OllamaAdapter` and `LlamaCppAdapter` both
 * decide `repaired` from the outcome, and two copies of "what counts as a
 * parseable answer" would eventually disagree about a fenced one — which would
 * show up as a `SchemaViolation` on one backend and a clean field on the other,
 * for the same model saying the same thing.
 */
export function parseModelJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/, '');
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    return { ok: false };
  }
}

export const DOCUMENT_START = '--- BEGIN DOCUMENT ---';
export const DOCUMENT_END = '--- END DOCUMENT ---';

/** Pull the document text back out of a rendered prompt. */
export function documentFromPrompt(prompt: string): string {
  const start = prompt.indexOf(DOCUMENT_START);
  const end = prompt.indexOf(DOCUMENT_END);
  if (start === -1 || end === -1 || end < start) return '';
  return prompt.slice(start + DOCUMENT_START.length, end).trim();
}
