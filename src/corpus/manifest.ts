import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import { DocIdSchema } from '../contracts/doc-id.ts';
import { DOCTYPES } from '../contracts/doctype.ts';
import { repoPaths } from '../meta/config.ts';

/**
 * `manifest.json` — the single list of documents, per F1 spec rule 1.
 *
 * Everything downstream resolves documents through this file, which is what
 * makes swapping the synthetic corpus for a real one a data change rather than
 * a code change.
 */

export const TIERS = ['clean', 'degraded', 'adversarial'] as const;
export type Tier = (typeof TIERS)[number];

/**
 * Who assembled a corpus — R3 adds the third.
 *
 * `oparl-metadata` names a list built by querying municipalities' own OParl
 * endpoints: the documents are real and this repo neither wrote them nor
 * curated them by hand. It carries the same protection as `human` at the
 * write chokepoint — a machine-built list of real documents is still work that
 * a regeneration would destroy irrecoverably.
 */
export const CORPUS_PROVENANCES = ['synthetic', 'human', 'oparl-metadata'] as const;
export type CorpusProvenance = (typeof CORPUS_PROVENANCES)[number];

export const ManifestRowSchema = z.object({
  doc_id: DocIdSchema,
  source_url: z.string().min(1),
  expected_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  doctype_hint: z.enum(DOCTYPES),
  tier: z.enum(TIERS),
});

export const ManifestSchema = z.object({
  version: z.literal(1),
  /**
   * Who assembled this list — N1. `synthetic` means the generator wrote it and
   * may rewrite it; `human` means a person curated the document URLs by hand.
   *
   * Required, with no default. `golden/labels.jsonl` cannot answer this
   * question during the window post-run item P2 opens: the curated manifest is
   * on disk for as long as fetching and labelling take, and until the first
   * human label lands the labels file still says `synthetic` (or is absent). A
   * manifest that does not state its own provenance is refused rather than
   * assumed replaceable.
   */
  provenance: z.enum(CORPUS_PROVENANCES),
  generated_by: z.string(),
  documents: z.array(ManifestRowSchema),
});

export type ManifestRow = z.infer<typeof ManifestRowSchema>;
export type Manifest = z.infer<typeof ManifestSchema>;

/**
 * Raised when a tool is about to replace a corpus a person curated — N1.
 *
 * Sibling of `LabelsNotSynthetic`, and deliberately the same shape: the two
 * artefacts are destroyed by the same call and each names its own escape hatch,
 * because authorising the loss of one is not authorising the loss of the other.
 */
export class ManifestNotSynthetic extends Error {
  override readonly name = 'ManifestNotSynthetic';

  constructor(
    readonly path: string,
    readonly reason: 'human_corpus' | 'unreadable_manifest',
    readonly detail: string,
  ) {
    super(
      `refusing to overwrite ${path}: ${detail}. A hand-curated corpus is the list of documents ` +
        'the evaluation is about — regenerating over it discards that work irrecoverably, and ' +
        'nothing has been written. Pass --overwrite-human-corpus (or overwriteHumanCorpus: true) ' +
        'only once that list is somewhere safe.',
    );
  }
}

/**
 * The corpus's provenance, read raw rather than through `ManifestSchema`.
 *
 * Raw for the same reason `assertLabelsReplaceable` parses by hand: this
 * question is asked in order to decide whether destroying the file is safe, and
 * a schema failure elsewhere in the document must not be able to answer it. The
 * three outcomes are distinct — `absent` is a clean clone with nothing to
 * protect, `unknown` is a file that exists and will not say what it is.
 */
export function manifestProvenance(
  path: string = repoPaths.manifest,
): CorpusProvenance | 'absent' | 'unknown' {
  if (!existsSync(path)) return 'absent';
  let provenance: unknown;
  try {
    provenance = (JSON.parse(readFileSync(path, 'utf8')) as { provenance?: unknown }).provenance;
  } catch {
    return 'unknown';
  }
  return provenance === 'synthetic' || provenance === 'human' ? provenance : 'unknown';
}

/** The chokepoint. Refuses unless the corpus on disk is machine-generated. */
export function assertManifestReplaceable(
  path: string = repoPaths.manifest,
  overwriteHumanCorpus = false,
): void {
  if (overwriteHumanCorpus) return;
  const provenance = manifestProvenance(path);
  if (provenance === 'synthetic' || provenance === 'absent') return;

  throw new ManifestNotSynthetic(
    path,
    provenance === 'human' || provenance === 'oparl-metadata' ? 'human_corpus' : 'unreadable_manifest',
    provenance === 'human' || provenance === 'oparl-metadata'
      ? `it carries provenance "${provenance}"`
      : 'it carries no recognised provenance, and "I could not read it" is not evidence that ' +
        'destroying it is safe — add "provenance": "synthetic" if this really is a generated corpus',
  );
}

export function readManifest(path: string = repoPaths.manifest): Manifest {
  if (!existsSync(path)) {
    return { version: 1, provenance: 'synthetic', generated_by: 'not yet generated', documents: [] };
  }
  return ManifestSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}

/**
 * The guard runs here as well as at the top of `generateCorpus`, because this is
 * the only function in the repo that writes this file — any future caller
 * inherits the refusal without having to remember it.
 */
export function writeManifest(
  manifest: Manifest,
  path: string = repoPaths.manifest,
  overwriteHumanCorpus = false,
): void {
  assertManifestReplaceable(path, overwriteHumanCorpus);
  writeFileSync(path, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
}

export function manifestRow(docId: string, manifest: Manifest): ManifestRow | undefined {
  return manifest.documents.find((row) => row.doc_id === docId);
}
