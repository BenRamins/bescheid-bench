import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { GoldenLabelSchema, type GoldenLabel } from '../contracts/label.ts';
import { repoPaths } from '../meta/config.ts';

/** `golden/labels.jsonl` — one JSON object per line, per F1 spec rule 4. */

/**
 * Raised when a tool is about to replace ground truth a person wrote — R1.
 *
 * `reason` separates the two ways the audit refuses: `human_rows` is a row that
 * says so, `unreadable_rows` is a row whose provenance could not be established.
 * Both refuse, because "I could not read it" is not evidence that destroying it
 * is safe.
 */
export class LabelsNotSynthetic extends Error {
  override readonly name = 'LabelsNotSynthetic';

  constructor(
    readonly path: string,
    readonly reason: 'human_rows' | 'unreadable_rows',
    readonly detail: string,
  ) {
    super(
      `refusing to overwrite ${path}: ${detail}. Run-1 decision 11 — the agent never writes a ` +
        'label for a document it did not generate — makes human rows the one artefact in this ' +
        'repo that cannot be regenerated, so nothing has been written. Pass ' +
        '--overwrite-human-labels (or overwriteHumanLabels: true) only once those rows are ' +
        'somewhere safe.',
    );
  }
}

/**
 * The chokepoint. Refuses unless every row on disk is machine-generated.
 *
 * Deliberately raw: the lines are read as text and parsed one at a time rather
 * than through `GoldenLabelSchema`, so a file that is half-hand-edited refuses
 * with a line number instead of a validation stack — and so a row that no longer
 * parses cannot slip past a lenient reader. A missing file passes: a clean clone
 * has nothing to protect.
 */
export function assertLabelsReplaceable(
  path: string = repoPaths.labels,
  overwriteHumanLabels = false,
): void {
  if (overwriteHumanLabels) return;
  if (!existsSync(path)) return;

  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    if (raw.trim() === '') continue;
    const at = `line ${index + 1}`;

    let provenance: unknown;
    try {
      provenance = (JSON.parse(raw) as { provenance?: unknown }).provenance;
    } catch {
      throw new LabelsNotSynthetic(path, 'unreadable_rows', `${at} is not valid JSON`);
    }

    if (provenance === 'human') {
      throw new LabelsNotSynthetic(path, 'human_rows', `${at} carries provenance "human"`);
    }
    if (provenance !== 'synthetic') {
      throw new LabelsNotSynthetic(
        path,
        'unreadable_rows',
        `${at} carries no recognised provenance (${JSON.stringify(provenance)})`,
      );
    }
  }
}

/**
 * Whether every row in the labels file carries `provenance: "synthetic"` —
 * read raw, one field at a time, never through `GoldenLabelSchema` — N5.
 *
 * `corpusIsProvablySynthetic` (`src/llm/fixture.ts`) only needs this one
 * boolean, and answering it must not require every row to be fully valid: a
 * half-edited `labels.jsonl` — one row mid-edit while labelling is under way —
 * is the normal state of this file for the whole of post-run item P2, and it
 * must not crash a caller that only wants to know whether deriving against
 * this corpus is still honest (R10, N1). So a row that cannot be parsed, or
 * whose `provenance` is not the literal string `"synthetic"`, disqualifies —
 * same reasoning as `assertLabelsReplaceable` and `manifestProvenance`. A row
 * that fails validation on some *other* field still counts as synthetic: this
 * only ever asks about `provenance`.
 */
export function labelsProvablySynthetic(path: string = repoPaths.labels): boolean {
  return readRawLabelLines(path).every((line) => {
    let provenance: unknown;
    try {
      provenance = (JSON.parse(line) as { provenance?: unknown }).provenance;
    } catch {
      return false;
    }
    return provenance === 'synthetic';
  });
}

/**
 * Raised when a stored label fails `GoldenLabelSchema` in `readLabels` — a
 * full-validation failure, distinct from the raw provenance checks above.
 * Named per the repo convention that errors are named types rather than a bare
 * `Error` — N5.
 */
export class LabelSchemaViolation extends Error {
  override readonly name = 'LabelSchemaViolation';

  constructor(
    readonly path: string,
    readonly line: number,
    readonly issues: string[],
  ) {
    super(`${path} line ${line}: ${issues.join('; ')}`);
  }
}

export function readLabels(path: string = repoPaths.labels): GoldenLabel[] {
  if (!existsSync(path)) return [];
  return readRawLabelLines(path).map((line, index) => {
    const parsed = GoldenLabelSchema.safeParse(JSON.parse(line));
    if (!parsed.success) {
      throw new LabelSchemaViolation(
        path,
        index + 1,
        parsed.error.issues.map((i) => i.message),
      );
    }
    return parsed.data;
  });
}

/** Lines as written, for the validator (which must report per-line failures). */
export function readRawLabelLines(path: string = repoPaths.labels): string[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '');
}

/**
 * Write labels sorted by `doc_id` with stable key order, so regenerating at the
 * same seed produces a byte-identical file.
 *
 * The guard runs here as well as at the top of `generateCorpus`, because this is
 * the only function in the repo that writes this file — any future caller
 * inherits the refusal without having to remember it.
 */
export function writeLabels(
  labels: readonly GoldenLabel[],
  path: string = repoPaths.labels,
  overwriteHumanLabels = false,
): void {
  assertLabelsReplaceable(path, overwriteHumanLabels);
  const body = [...labels]
    .sort((a, b) => a.doc_id.localeCompare(b.doc_id))
    .map((label) => JSON.stringify(orderKeys(label)))
    .join('\n');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body + '\n', 'utf8');
}

function orderKeys(label: GoldenLabel): Record<string, unknown> {
  return {
    doc_id: label.doc_id,
    sha256: label.sha256,
    source_url: label.source_url,
    doctype: label.doctype,
    split: label.split,
    fields: label.fields,
    expected_deadline: label.expected_deadline,
    ...(label.deadline_unlabelled === true ? { deadline_unlabelled: true } : {}),
    label_version: label.label_version,
    labelled_at: label.labelled_at,
    provenance: label.provenance,
  };
}

export function labelsById(labels: readonly GoldenLabel[]): Map<string, GoldenLabel> {
  return new Map(labels.map((label) => [label.doc_id, label]));
}
