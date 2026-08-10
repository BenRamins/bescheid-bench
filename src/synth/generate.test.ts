import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GoldenLabel } from '../contracts/label.ts';
import {
  ManifestNotSynthetic,
  readManifest,
  writeManifest,
  type Manifest,
} from '../corpus/manifest.ts';
import { LabelsNotSynthetic, readLabels, writeLabels } from '../golden/labels.ts';
import { readSeal, recordSealRead } from '../golden/seal.ts';
import { repoPaths, resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { generateCorpus } from './generate.ts';

/**
 * R1, end to end: `pnpm generate:corpus` and `pnpm demo` both reach
 * `generateCorpus`, and `generateCorpus` rewrites `manifest.json`,
 * `golden/labels.jsonl` and `golden/SEAL.md` unconditionally.
 *
 * The manifest goes first, so a guard placed next to the labels write would have
 * destroyed it before refusing. These tests pin the placement — at the top, before
 * any write — by asserting that a refusal leaves *nothing at all* behind.
 *
 * Everything runs against a temporary `$GROUND_TRUTH_DIR` and a temporary
 * `$DATA_DIR`. The overwrite path is proven only here; it is never exercised
 * against the tracked tree.
 */

const scratch: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A disposable ground truth and data tree, wired the way a real run wires them. */
function scratchTree(): ResolvedConfig {
  const root = mkdtempSync(join(tmpdir(), 'generate-guard-'));
  scratch.push(root);
  vi.stubEnv('GROUND_TRUTH_DIR', root);
  return { ...resolveConfig(), dataDir: join(root, 'data') };
}

function humanLabel(docId: string): GoldenLabel {
  return {
    doc_id: docId,
    sha256: 'b'.repeat(64),
    source_url: `file:data/source/${docId}.pdf`,
    doctype: 'kommunal_gebuehren',
    split: 'dev',
    fields: {
      issuing_authority: 'Stadt Leipzig',
      aktenzeichen: '12-3456-7890',
      bescheid_date: '2024-05-02',
    },
    expected_deadline: '2024-06-05',
    label_version: 'v1',
    labelled_at: '2026-07-29T09:00:00.000Z',
    provenance: 'human',
  };
}

describe('generateCorpus over human ground truth', () => {
  it('refuses, and writes nothing at all — not even a PDF', async () => {
    const config = scratchTree();
    writeLabels([humanLabel('real-0001')], repoPaths.labels, true);
    const before = readFileSync(repoPaths.labels);

    await expect(generateCorpus({ count: 1, seed: 1, config })).rejects.toThrow(LabelsNotSynthetic);

    expect(readFileSync(repoPaths.labels).equals(before)).toBe(true);
    expect(existsSync(repoPaths.manifest)).toBe(false);
    expect(existsSync(repoPaths.seal)).toBe(false);
    expect(existsSync(join(config.dataDir, 'source'))).toBe(false);
    expect(existsSync(join(config.dataDir, 'corpus'))).toBe(false);
  });

  it('names the file and the escape hatch rather than a validation stack', async () => {
    const config = scratchTree();
    writeLabels([humanLabel('real-0001')], repoPaths.labels, true);

    await expect(generateCorpus({ count: 1, seed: 1, config })).rejects.toThrow(
      /--overwrite-human-labels/,
    );
    await expect(generateCorpus({ count: 1, seed: 1, config })).rejects.toThrow(/labels\.jsonl/);
  });

  it('overwrites only when asked explicitly, and carries the seal counter forward', async () => {
    const config = scratchTree();
    await generateCorpus({ count: 1, seed: 1, config });
    writeLabels([...readLabels(), humanLabel('real-0001')], repoPaths.labels, true);
    recordSealRead('2026-07-29T09:00:00.000Z');
    expect(readSeal().reads).toBe(1);

    await expect(generateCorpus({ count: 1, seed: 1, config })).rejects.toThrow(LabelsNotSynthetic);

    const result = await generateCorpus({
      count: 1,
      seed: 1,
      config,
      overwriteHumanLabels: true,
    });

    expect(result.labels.every((label) => label.provenance === 'synthetic')).toBe(true);
    expect(readLabels().some((label) => label.doc_id === 'real-0001')).toBe(false);
    // The seal is re-written on every generation; the read counter is history,
    // and history is never reset by tooling.
    expect(readSeal().reads).toBe(1);
  });
});

describe('generateCorpus over its own output', () => {
  it('regenerates freely — this is what keeps demo, smoke and CI working', async () => {
    const config = scratchTree();

    const first = await generateCorpus({ count: 1, seed: 1, config });
    const labelsAfterFirst = readFileSync(repoPaths.labels);
    const second = await generateCorpus({ count: 1, seed: 1, config });

    expect(second.labels).toEqual(first.labels);
    expect(readFileSync(repoPaths.labels).equals(labelsAfterFirst)).toBe(true);
    expect(readLabels().every((label) => label.provenance === 'synthetic')).toBe(true);
    expect(existsSync(repoPaths.manifest)).toBe(true);
    expect(readManifest().provenance).toBe('synthetic');
  });
});

/**
 * N1. post-run item P2's order is: curate `manifest.json` with 35–45 real URLs
 * → `pnpm fetch:corpus` → *then* label. R1's guard reads `golden/labels.jsonl`,
 * which through both of those steps still says `synthetic` or does not exist —
 * so the curated list was regenerated over without a word.
 *
 * The distinguishing case is the second test: labels that are legitimately
 * synthetic, next to a manifest that is not. A guard reading only the labels
 * passes it.
 */
describe('generateCorpus against a hand-curated corpus', () => {
  /** What a person has after an afternoon on P2's first step. */
  function curatedManifest(): Manifest {
    return {
      version: 1,
      provenance: 'human',
      generated_by: 'hand-curated from published Musterbescheide — 40 real document URLs',
      documents: [
        {
          doc_id: 'real-0001',
          source_url: 'https://example.invalid/bescheid-0001.pdf',
          expected_sha256: 'c'.repeat(64),
          doctype_hint: 'kommunal_gebuehren',
          tier: 'clean',
        },
      ],
    };
  }

  it('refuses before any write, leaving the curated list byte-identical', async () => {
    const config = scratchTree();
    writeManifest(curatedManifest(), repoPaths.manifest, true);
    const before = readFileSync(repoPaths.manifest);

    await expect(generateCorpus({ count: 1, seed: 1, config })).rejects.toThrow(
      ManifestNotSynthetic,
    );

    expect(readFileSync(repoPaths.manifest).equals(before)).toBe(true);
    expect(existsSync(repoPaths.labels)).toBe(false);
    expect(existsSync(repoPaths.seal)).toBe(false);
    expect(existsSync(join(config.dataDir, 'source'))).toBe(false);
    expect(existsSync(join(config.dataDir, 'corpus'))).toBe(false);
  });

  it('refuses while the labels are still legitimately synthetic', async () => {
    const config = scratchTree();
    // Run 1's ground truth, untouched, exactly as it sits before labelling
    // starts — the state R1's guard reads as "safe to regenerate".
    await generateCorpus({ count: 1, seed: 1, config });
    expect(readLabels().every((label) => label.provenance === 'synthetic')).toBe(true);

    writeManifest(curatedManifest(), repoPaths.manifest, true);
    const before = readFileSync(repoPaths.manifest);

    await expect(generateCorpus({ count: 1, seed: 1, config })).rejects.toThrow(
      ManifestNotSynthetic,
    );
    expect(readFileSync(repoPaths.manifest).equals(before)).toBe(true);
  });

  it('names the corpus flag, not the labels one — they authorise different losses', async () => {
    const config = scratchTree();
    writeManifest(curatedManifest(), repoPaths.manifest, true);

    await expect(generateCorpus({ count: 1, seed: 1, config })).rejects.toThrow(
      /--overwrite-human-corpus/,
    );
    // Authorising the loss of labels must not authorise the loss of the corpus.
    await expect(
      generateCorpus({ count: 1, seed: 1, config, overwriteHumanLabels: true }),
    ).rejects.toThrow(ManifestNotSynthetic);
  });

  it('overwrites only when asked explicitly', async () => {
    const config = scratchTree();
    writeManifest(curatedManifest(), repoPaths.manifest, true);

    const result = await generateCorpus({
      count: 1,
      seed: 1,
      config,
      overwriteHumanCorpus: true,
    });

    expect(result.manifest.provenance).toBe('synthetic');
    expect(readManifest().documents.some((row) => row.doc_id === 'real-0001')).toBe(false);
  });
});
