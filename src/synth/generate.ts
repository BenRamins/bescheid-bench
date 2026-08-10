import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { GoldenLabel } from '../contracts/label.ts';
import {
  assertManifestReplaceable,
  writeManifest,
  type Manifest,
  type ManifestRow,
} from '../corpus/manifest.ts';
import { assignSplit } from '../corpus/split.ts';
import { assertLabelsReplaceable, writeLabels } from '../golden/labels.ts';
import { writeSeal } from '../golden/seal.ts';
import { dataPaths, repoPaths, resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { LABEL_EPOCH, LABEL_VERSION, planCorpus, type PlannedDocument } from './content.ts';
import { renderDocument } from './render.ts';

/**
 * `pnpm generate:corpus` — writes the synthetic corpus and its ground truth.
 *
 * Run-1 decision 9: the generator knows the truth by construction, because it
 * wrote the values into the document. That is the only reason a label may be
 * machine-written at all (decision 11), and every surface that reports a number
 * derived from these labels says `synthetic`.
 */

export interface GenerateOptions {
  count: number;
  seed: number;
  /** Also emit the degraded tier and the adversarial files (F2.S2). */
  degraded?: boolean;
  config?: ResolvedConfig;
  /**
   * Replace `golden/labels.jsonl` even where a row says a person wrote it — R1.
   * Off by default, and there is no reason for any automated caller to set it.
   */
  overwriteHumanLabels?: boolean;
  /**
   * Replace `manifest.json` even where it says a person curated it — N1.
   *
   * Separate from `overwriteHumanLabels` rather than folded into it: the two
   * destroy different work, and authorising the loss of hand-written labels is
   * not authorising the loss of a hand-curated document list. Regenerating over
   * both is two deliberate acts, which is the correct amount of friction.
   */
  overwriteHumanCorpus?: boolean;
}

export interface GenerateResult {
  clean: number;
  degraded: number;
  adversarial: number;
  corpusDir: string;
  labels: GoldenLabel[];
  manifest: Manifest;
}

export function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Where a document's pristine bytes live before `fetch:corpus` copies them. */
export function sourcePath(config: ResolvedConfig, docId: string): string {
  return join(config.dataDir, 'source', `${docId}.pdf`);
}

export function corpusPath(config: ResolvedConfig, docId: string): string {
  return join(dataPaths(config).corpus, `${docId}.pdf`);
}

function labelFor(doc: PlannedDocument, digest: string, sourceUrl: string): GoldenLabel {
  return {
    doc_id: doc.docId,
    sha256: digest,
    source_url: sourceUrl,
    doctype: doc.doctype,
    split: assignSplit(doc.docId),
    fields: {
      issuing_authority: doc.authorityLabel,
      aktenzeichen: doc.aktenzeichen,
      bescheid_date: doc.bescheidDate,
    },
    expected_deadline: doc.expectedDeadline,
    label_version: LABEL_VERSION,
    labelled_at: LABEL_EPOCH,
    provenance: 'synthetic',
  };
}

/**
 * The `source_url` recorded in the manifest and the label.
 *
 * Repo-relative `file:` wherever possible, so `manifest.json` and
 * `golden/labels.jsonl` stay portable and diffable across machines — tracked
 * ground truth that embeds one developer's absolute paths is not reproducible
 * ground truth. Falls back to an absolute `file://` URL when `$DATA_DIR` lives
 * outside the repo; `fetch:corpus` reads all three forms.
 */
export function sourceUrlFor(config: ResolvedConfig, absolutePath: string): string {
  const rel = relative(config.repoRoot, absolutePath);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) {
    return pathToFileURL(absolutePath).href;
  }
  return `file:${rel.split('\\').join('/')}`;
}

/** Write the bytes to both the pristine source tree and the working corpus. */
export function emitDocument(config: ResolvedConfig, docId: string, bytes: Uint8Array): string {
  const source = sourcePath(config, docId);
  mkdirSync(join(config.dataDir, 'source'), { recursive: true });
  mkdirSync(dataPaths(config).corpus, { recursive: true });
  writeFileSync(source, bytes);
  writeFileSync(corpusPath(config, docId), bytes);
  return sourceUrlFor(config, source);
}

export async function generateCorpus(options: GenerateOptions): Promise<GenerateResult> {
  // R1, first statement and before any write at all — PDFs included. The
  // manifest is rewritten before the labels are, so a guard sitting next to the
  // labels write would already have destroyed `manifest.json` by the time it
  // refused. Refusing here leaves the tree exactly as it was found.
  //
  // N1: both artefacts are asked, because they become human at different times.
  // post-run item P2 curates the manifest first and labels afterwards, so for
  // the whole of fetching and the first pass of labelling the manifest is the
  // only one of the two that knows a person has been at work.
  assertManifestReplaceable(repoPaths.manifest, options.overwriteHumanCorpus);
  assertLabelsReplaceable(repoPaths.labels, options.overwriteHumanLabels);

  const config = options.config ?? resolveConfig();
  const planned = planCorpus(options.count, options.seed);

  const rows: ManifestRow[] = [];
  const labels: GoldenLabel[] = [];

  for (const doc of planned) {
    const rendered = await renderDocument(doc);
    const digest = sha256(rendered.bytes);
    const sourceUrl = emitDocument(config, doc.docId, rendered.bytes);
    rows.push({
      doc_id: doc.docId,
      source_url: sourceUrl,
      expected_sha256: digest,
      doctype_hint: doc.doctype,
      tier: 'clean',
    });
    labels.push(labelFor(doc, digest, sourceUrl));
  }

  let degradedCount = 0;
  let adversarialCount = 0;
  if (options.degraded === true) {
    const { emitDegradedAndAdversarial } = await import('./degrade.ts');
    const derived = await emitDegradedAndAdversarial(config, planned, options.seed);
    rows.push(...derived.rows);
    labels.push(...derived.labels);
    degradedCount = derived.rows.filter((row) => row.tier === 'degraded').length;
    adversarialCount = derived.rows.filter((row) => row.tier === 'adversarial').length;
  }

  const manifest: Manifest = {
    version: 1,
    provenance: 'synthetic',
    generated_by: `pnpm generate:corpus --count=${options.count} --seed=${options.seed}${
      options.degraded === true ? ' --degraded' : ''
    }`,
    documents: [...rows].sort((a, b) => a.doc_id.localeCompare(b.doc_id)),
  };
  writeManifest(manifest, repoPaths.manifest, options.overwriteHumanCorpus);
  writeLabels(labels, repoPaths.labels, options.overwriteHumanLabels);
  // Re-seal so the recorded digest always describes the labels on disk. The read
  // counter is carried forward, never reset — see golden/SEAL.md.
  writeSeal({ labels, provenance: 'synthetic', sealedAt: new Date().toISOString() });

  return {
    clean: planned.length,
    degraded: degradedCount,
    adversarial: adversarialCount,
    corpusDir: dataPaths(config).corpus,
    labels,
    manifest,
  };
}
