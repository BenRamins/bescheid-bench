import { z } from 'zod';

/**
 * `doc_id` — the one identifier that becomes a filesystem path.
 *
 * A document id is concatenated straight into a path in five places:
 * `$DATA_DIR/corpus/<doc_id>.pdf` (`src/corpus/fetch.ts`),
 * `$DATA_DIR/results/<doc_id>.json` (`src/extract/results.ts`), the OCR cache
 * (`src/ocr/analyze.ts`, twice) and the generator (`src/synth/generate.ts`).
 * `path.join` *normalises* `..` segments rather than rejecting them, so an
 * unconstrained id is a path-traversal primitive: a manifest row reading
 * `"doc_id": "../../golden/splits"` makes `pnpm pipeline` overwrite
 * `golden/splits.json` with a pipeline result, and the `.pdf`/`.json` suffix is
 * the only thing bounding where the write lands.
 *
 * In run 1 the manifest was written by the generator, so the value was known
 * good. In run 2 it is hand-curated — possibly by a third party — which is the
 * moment this stops being theoretical. Constrain it once, at the schema
 * boundary, so every consumer inherits the guarantee instead of each one
 * remembering to re-check.
 *
 * The shape is deliberately narrow: a filename token. No slash, no backslash, no
 * dot-segment, no whitespace, no shell metacharacter — which also makes it inert
 * as an argument to `src/meta/smoke.ts`'s shell (see `SHELL_SAFE` there; the two
 * boundaries are independent on purpose). Every id in the current corpus
 * (`syn-1-000`, `adversarial-1-encrypted`, …) already satisfies it.
 */
export const DOC_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const DocIdSchema = z
  .string()
  .regex(
    DOC_ID_PATTERN,
    'doc_id must be a simple filename token: 1-128 characters of A-Z a-z 0-9 . _ -, starting alphanumeric',
  );

/** True when a value is safe to interpolate into a path. */
export function isDocId(value: string): boolean {
  return DOC_ID_PATTERN.test(value);
}
