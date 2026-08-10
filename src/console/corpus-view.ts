import { existsSync, readFileSync } from 'node:fs';
import type { Split } from '../contracts/label.ts';
import {
  ManifestNotSynthetic,
  TIERS,
  assertManifestReplaceable,
  manifestProvenance,
  readManifest,
  type CorpusProvenance,
  type Manifest,
  type Tier,
} from '../corpus/manifest.ts';
import { provenanceBanner } from '../eval/report.ts';
import {
  LabelsNotSynthetic,
  assertLabelsReplaceable,
  readLabels,
  readRawLabelLines,
} from '../golden/labels.ts';
import type { Seal } from '../golden/seal.ts';
import { validateGolden } from '../golden/validate.ts';
import { repoPaths } from '../meta/config.ts';
import { buildSealStatus } from './seal-view.ts';

/**
 * `src/console/corpus-view.ts` — OC-10.
 *
 * `GET /api/corpus` — the corpus and ground-truth panel, and the one gate
 * every regenerating action in the console shares. Nothing here re-derives a
 * refusal: `regenerate` runs the real `assertManifestReplaceable` /
 * `assertLabelsReplaceable` guards (`src/corpus/manifest.ts`,
 * `src/golden/labels.ts`) in try/catch and reports back their own `.reason`
 * and `.detail` — never `.message`, which is the only field that would carry
 * the `--overwrite-human-*` flag text into the JSON body. This file never
 * imports, constructs or names either flag, and never passes `true` for
 * either guard's second argument — there is no code path here that could
 * authorise an overwrite even by accident.
 *
 * A pre-click reason can therefore never disagree with the refusal a forced
 * API call would get: it is the same call, read the same way `pnpm
 * generate:corpus` itself reads it (`scripts/generate-corpus.ts`).
 */

// ---- The gate ---------------------------------------------------------------

/** The two allowlisted commands (`src/console/runner.ts`) that reach `generateCorpus`. */
export const REGENERATING_COMMANDS = ['generate:corpus', 'demo'] as const;

export interface RegenerateReason {
  readonly artefact: 'manifest.json' | 'golden/labels.jsonl';
  /** `error.reason` — `'human_corpus' | 'unreadable_manifest' | 'human_rows' | 'unreadable_rows'`. */
  readonly reason: string;
  /** `error.detail` — never `error.message`, which carries the `--overwrite-human-*` sentence. */
  readonly detail: string;
}

export interface CorpusRegenerateView {
  readonly allowed: boolean;
  readonly reasons: readonly RegenerateReason[];
  /** `REGENERATING_COMMANDS` when `!allowed`, else `[]` — the client's whole policy is this array. */
  readonly blockedCommands: readonly string[];
}

/**
 * Both guards run unconditionally, in independent try/catch blocks, so both
 * reasons appear when both artefacts are human — an operator who fixed only
 * one should not be told the coast is clear.
 */
function buildRegenerate(manifestPath: string, labelsPath: string): CorpusRegenerateView {
  const reasons: RegenerateReason[] = [];

  try {
    assertManifestReplaceable(manifestPath);
  } catch (error) {
    if (!(error instanceof ManifestNotSynthetic)) throw error;
    reasons.push({ artefact: 'manifest.json', reason: error.reason, detail: error.detail });
  }

  try {
    assertLabelsReplaceable(labelsPath);
  } catch (error) {
    if (!(error instanceof LabelsNotSynthetic)) throw error;
    reasons.push({ artefact: 'golden/labels.jsonl', reason: error.reason, detail: error.detail });
  }

  const allowed = reasons.length === 0;
  return { allowed, reasons, blockedCommands: allowed ? [] : [...REGENERATING_COMMANDS] };
}

// ---- The manifest block ------------------------------------------------------

type ArtefactProvenance = CorpusProvenance | 'absent' | 'unknown';

export interface CorpusManifestView {
  readonly provenance: ArtefactProvenance;
  readonly generatedBy: string;
  readonly documentCount: number;
  readonly tierCounts: Record<Tier, number>;
  readonly readError: string | null;
}

function emptyTierCounts(): Record<Tier, number> {
  return Object.fromEntries(TIERS.map((tier) => [tier, 0])) as Record<Tier, number>;
}

/**
 * `provenance` always comes from `manifestProvenance` (total, raw) so it
 * survives a schema-invalid file untouched; `readManifest` (best-effort,
 * throws on bad JSON or a schema violation) supplies the rest, and its
 * fallback on failure is an empty manifest — not a partially-trusted one, per
 * this repo's fail-closed reading of unvalidated data.
 */
function readManifestView(path: string): { view: CorpusManifestView; manifest: Manifest } {
  const provenance = manifestProvenance(path);
  try {
    const manifest = readManifest(path);
    const tierCounts = emptyTierCounts();
    for (const row of manifest.documents) tierCounts[row.tier] += 1;
    return {
      manifest,
      view: {
        provenance,
        generatedBy: manifest.generated_by,
        documentCount: manifest.documents.length,
        tierCounts,
        readError: null,
      },
    };
  } catch (error) {
    return {
      manifest: { version: 1, provenance: 'synthetic', generated_by: '', documents: [] },
      view: {
        provenance,
        generatedBy: '',
        documentCount: 0,
        tierCounts: emptyTierCounts(),
        readError: (error as Error).message,
      },
    };
  }
}

// ---- The labels block ---------------------------------------------------------

export interface CorpusLabelsView {
  readonly provenance: ArtefactProvenance;
  readonly rowCount: number;
  readonly splitCounts: Record<Split, number>;
  readonly deadlineUnlabelled: number;
  readonly violations: readonly string[];
  readonly readError: string | null;
}

/**
 * The same raw, one-line-at-a-time scan `assertLabelsReplaceable` and
 * `labelsProvablySynthetic` use (`src/golden/labels.ts`), widened from their
 * boolean/throwing shapes into the four-valued classification the badge
 * needs. A human row wins over an unreadable one when both are present,
 * because it is the more actionable thing to tell an operator. Zero
 * non-blank lines — file absent or present-but-empty — is `'absent'`: a
 * clean clone with nothing to protect, same reading `assertLabelsReplaceable`
 * gives it.
 */
function rawLabelsProvenance(path: string): ArtefactProvenance {
  const lines = readRawLabelLines(path);
  if (lines.length === 0) return 'absent';

  let sawUnknown = false;
  for (const line of lines) {
    let provenance: unknown;
    try {
      provenance = (JSON.parse(line) as { provenance?: unknown }).provenance;
    } catch {
      sawUnknown = true;
      continue;
    }
    if (provenance === 'human') return 'human';
    if (provenance !== 'synthetic') sawUnknown = true;
  }
  return sawUnknown ? 'unknown' : 'synthetic';
}

/**
 * `validateGolden` is total today (every per-line failure is caught inside it
 * and reported as a violation, never thrown) — it is still wrapped, because
 * "never 500 the route" has to hold even if that stops being true later, not
 * just while it happens to be true now. `readLabels` is genuinely
 * best-effort: a schema-invalid row makes it throw `LabelSchemaViolation`
 * (or a raw `SyntaxError` on a non-JSON row), which is caught here and turned
 * into a stated fallback for the banner — `rowCount`, `splitCounts` and
 * `violations` all come from the lines/validator above and are unaffected.
 */
function readLabelsView(path: string, manifest: Manifest): { view: CorpusLabelsView; banner: string } {
  const provenance = rawLabelsProvenance(path);
  const lines = readRawLabelLines(path);

  let splitCounts: Record<Split, number> = { dev: 0, test: 0 };
  let deadlineUnlabelled = 0;
  let violations: readonly string[];
  try {
    const report = validateGolden(lines, manifest);
    splitCounts = report.counts;
    deadlineUnlabelled = report.deadlineUnlabelled;
    violations = report.violations;
  } catch (error) {
    violations = [`golden/labels.jsonl could not be validated: ${(error as Error).message}`];
  }

  try {
    const banner = provenanceBanner(readLabels(path));
    return {
      banner,
      view: { provenance, rowCount: lines.length, splitCounts, deadlineUnlabelled, violations, readError: null },
    };
  } catch (error) {
    const message = (error as Error).message;
    return {
      banner: `corpus provenance: unknown — golden/labels.jsonl does not parse cleanly (${message}).`,
      view: {
        provenance,
        rowCount: lines.length,
        splitCounts,
        deadlineUnlabelled,
        violations,
        readError: message,
      },
    };
  }
}

// ---- The splits block -----------------------------------------------------

export interface CorpusSplitsView {
  readonly present: boolean;
  readonly algorithm: string | null;
  readonly devShare: number | null;
  readonly counts: Record<Split, number> | null;
  readonly readError: string | null;
}

function isSplitCounts(value: unknown): value is Record<Split, number> {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Record<string, unknown>).dev === 'number' &&
    typeof (value as Record<string, unknown>).test === 'number'
  );
}

/**
 * `golden/splits.json` has no reader anywhere else in `src/` —
 * `scripts/assign-splits.ts` only ever writes it — so this `JSON.parse` is a
 * third throwing call site with no existing best-effort wrapper to reuse.
 * Absence is not an error (`assign:splits` simply has not run yet); a
 * present-but-unparseable or wrong-shaped file is.
 */
function readSplitsView(path: string): CorpusSplitsView {
  if (!existsSync(path)) {
    return { present: false, algorithm: null, devShare: null, counts: null, readError: null };
  }
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as {
      algorithm?: unknown;
      dev_share?: unknown;
      counts?: unknown;
    };
    if (typeof raw.algorithm !== 'string' || typeof raw.dev_share !== 'number' || !isSplitCounts(raw.counts)) {
      throw new Error('does not match the expected { algorithm, dev_share, counts } shape');
    }
    return { present: true, algorithm: raw.algorithm, devShare: raw.dev_share, counts: raw.counts, readError: null };
  } catch (error) {
    return {
      present: true,
      algorithm: null,
      devShare: null,
      counts: null,
      readError: (error as Error).message,
    };
  }
}

// ---- The whole view -----------------------------------------------------------

export interface CorpusViewPaths {
  readonly manifest?: string;
  readonly labels?: string;
  readonly splits?: string;
  readonly seal?: string;
}

export interface CorpusViewBody {
  readonly banner: string;
  readonly manifest: CorpusManifestView;
  readonly labels: CorpusLabelsView;
  readonly splits: CorpusSplitsView;
  readonly seal: Seal;
  readonly regenerate: CorpusRegenerateView;
}

/**
 * Every path defaults to the live `repoPaths.*` getter, re-resolved on this
 * call — never a snapshot taken once at server startup — so a `GET
 * /api/corpus` always reads whatever `$GROUND_TRUTH_DIR` points at right now,
 * the same discipline `handleConfigGet` and every other view in this
 * directory already follow.
 */
export function buildCorpusView(paths: CorpusViewPaths = {}): CorpusViewBody {
  const manifestPath = paths.manifest ?? repoPaths.manifest;
  const labelsPath = paths.labels ?? repoPaths.labels;
  const splitsPath = paths.splits ?? repoPaths.splits;
  const sealPath = paths.seal ?? repoPaths.seal;

  const { view: manifest, manifest: manifestRecord } = readManifestView(manifestPath);
  const { view: labels, banner } = readLabelsView(labelsPath, manifestRecord);

  return {
    banner,
    manifest,
    labels,
    splits: readSplitsView(splitsPath),
    seal: buildSealStatus(sealPath),
    regenerate: buildRegenerate(manifestPath, labelsPath),
  };
}
