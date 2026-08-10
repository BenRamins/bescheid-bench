import { GoldenLabelSchema, type GoldenLabel, type Split } from '../contracts/label.ts';
import { readManifest, type Manifest } from '../corpus/manifest.ts';
import { readRawLabelLines } from './labels.ts';

/**
 * `pnpm validate:golden` — F1 spec rule 5.
 *
 * Checks schema conformance, one split per document, no empty field values, and
 * that every manifest row has a label. Reports counts per split and exits
 * non-zero on any violation, because a metric computed against unvalidated
 * ground truth is worse than no metric.
 */

export interface ValidationReport {
  ok: boolean;
  counts: Record<Split, number>;
  total: number;
  violations: string[];
  labels: GoldenLabel[];
  /** Labels carrying `deadline_unlabelled: true` — counted, never a violation. */
  deadlineUnlabelled: number;
}

export function validateGolden(
  lines: readonly string[] = readRawLabelLines(),
  manifest: Manifest = readManifest(),
): ValidationReport {
  const violations: string[] = [];
  const labels: GoldenLabel[] = [];
  const seen = new Map<string, Split>();
  const counts: Record<Split, number> = { dev: 0, test: 0 };

  lines.forEach((line, index) => {
    const lineNo = index + 1;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      violations.push(`line ${lineNo}: not valid JSON`);
      return;
    }

    const parsed = GoldenLabelSchema.safeParse(raw);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        violations.push(`line ${lineNo}: ${issue.path.join('.') || '(root)'} — ${issue.message}`);
      }
      return;
    }

    const label = parsed.data;

    // One split per document: a doc_id may not appear twice, and certainly not
    // in both splits — that is how a test document leaks into a dev number.
    const previous = seen.get(label.doc_id);
    if (previous !== undefined) {
      violations.push(
        `line ${lineNo}: duplicate label for ${label.doc_id} (already assigned to ${previous})`,
      );
      return;
    }
    seen.set(label.doc_id, label.split);

    if (label.fields !== null) {
      for (const [name, value] of Object.entries(label.fields)) {
        if (value.trim() === '') violations.push(`line ${lineNo}: empty field value ${name}`);
      }
    }

    counts[label.split] += 1;
    labels.push(label);
  });

  const deadlineUnlabelled = labels.filter((label) => label.deadline_unlabelled === true).length;

  for (const row of manifest.documents) {
    if (!seen.has(row.doc_id)) {
      violations.push(`manifest row ${row.doc_id} has no label in golden/labels.jsonl`);
    }
  }

  const manifestIds = new Set(manifest.documents.map((row) => row.doc_id));
  for (const docId of seen.keys()) {
    if (!manifestIds.has(docId)) {
      violations.push(`label ${docId} has no matching manifest row`);
    }
  }

  return {
    ok: violations.length === 0,
    counts,
    total: labels.length,
    violations,
    labels,
    deadlineUnlabelled,
  };
}

export function formatCounts(counts: Record<Split, number>): string {
  return `dev: ${counts.dev}, test: ${counts.test}`;
}
