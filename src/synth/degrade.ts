import { readFileSync } from 'node:fs';
import type { GoldenLabel } from '../contracts/label.ts';
import type { ManifestRow } from '../corpus/manifest.ts';
import { assignSplit } from '../corpus/split.ts';
import type { ResolvedConfig } from '../meta/config.ts';
import { buildAdversarialFiles } from './adversarial.ts';
import { LABEL_EPOCH, LABEL_VERSION, docIdFor, type PlannedDocument } from './content.ts';
import { corpusPath, emitDocument, sha256 } from './generate.ts';
import { degradeDocument } from './raster.ts';

/**
 * Emits the degraded tier and the adversarial files (F2.S2).
 *
 * A degraded row carries the *same* ground truth as its clean parent — it is
 * the same notice, badly scanned — so the metric it moves is extraction
 * quality, not label agreement. An adversarial row carries `doctype: unknown`
 * and no fields, because there is genuinely nothing there to label.
 */

export interface DerivedTiers {
  rows: ManifestRow[];
  labels: GoldenLabel[];
}

export async function emitDegradedAndAdversarial(
  config: ResolvedConfig,
  planned: readonly PlannedDocument[],
  seed: number,
): Promise<DerivedTiers> {
  const rows: ManifestRow[] = [];
  const labels: GoldenLabel[] = [];

  for (const doc of planned) {
    const cleanBytes = new Uint8Array(readFileSync(corpusPath(config, doc.docId)));
    const degradedBytes = await degradeDocument(cleanBytes, seed, doc.index);
    const docId = docIdFor(seed, doc.index, 'degraded');
    const digest = sha256(degradedBytes);
    const sourceUrl = emitDocument(config, docId, degradedBytes);

    rows.push({
      doc_id: docId,
      source_url: sourceUrl,
      expected_sha256: digest,
      doctype_hint: doc.doctype,
      tier: 'degraded',
    });
    labels.push({
      doc_id: docId,
      sha256: digest,
      source_url: sourceUrl,
      doctype: doc.doctype,
      split: assignSplit(docId),
      fields: {
        issuing_authority: doc.authorityLabel,
        aktenzeichen: doc.aktenzeichen,
        bescheid_date: doc.bescheidDate,
      },
      expected_deadline: doc.expectedDeadline,
      label_version: LABEL_VERSION,
      labelled_at: LABEL_EPOCH,
      provenance: 'synthetic',
    });
  }

  for (const file of await buildAdversarialFiles(seed)) {
    const digest = sha256(file.bytes);
    const sourceUrl = emitDocument(config, file.docId, file.bytes);
    rows.push({
      doc_id: file.docId,
      source_url: sourceUrl,
      expected_sha256: digest,
      doctype_hint: 'unknown',
      tier: 'adversarial',
    });
    labels.push({
      doc_id: file.docId,
      sha256: digest,
      source_url: sourceUrl,
      doctype: 'unknown',
      split: assignSplit(file.docId),
      fields: null,
      expected_deadline: null,
      label_version: LABEL_VERSION,
      labelled_at: LABEL_EPOCH,
      provenance: 'synthetic',
    });
  }

  return { rows, labels };
}
