import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GoldenLabel } from '../contracts/label.ts';
import { SEAL_FLAG, readSeal, recordSealRead, sealRefusal, testSplitDigest, writeSeal } from './seal.ts';

function label(docId: string, split: 'dev' | 'test'): GoldenLabel {
  return {
    doc_id: docId,
    sha256: 'a'.repeat(64),
    source_url: `file:data/source/${docId}.pdf`,
    doctype: 'grundsteuer_messbetrag',
    split,
    fields: {
      issuing_authority: 'Finanzamt München',
      aktenzeichen: '143/271/50815',
      bescheid_date: '2025-03-10',
    },
    expected_deadline: '2025-04-14',
    label_version: 'synthetic-1',
    labelled_at: '2026-01-01T00:00:00.000Z',
    provenance: 'synthetic',
  };
}

const LABELS = [label('a', 'dev'), label('b', 'test'), label('c', 'test')];

function scratchSeal(): string {
  return join(mkdtempSync(join(tmpdir(), 'seal-')), 'SEAL.md');
}

describe('the seal', () => {
  it('digests only the test-split lines, order-independently', () => {
    const forwards = testSplitDigest(LABELS);
    const backwards = testSplitDigest([...LABELS].reverse());
    expect(forwards.digest).toBe(backwards.digest);
    expect(forwards.documents).toBe(2);
    expect(forwards.digest).not.toBe(testSplitDigest([label('a', 'dev')]).digest);
  });

  it('digests this fixed label set to a pinned value — unmoved by the AMT-44 schema addition', () => {
    // `deadline_unlabelled` is optional and absent from every label above, and
    // `testSplitDigest` stringifies the label object directly rather than
    // through `orderKeys`, so adding the field to the schema must not move
    // this digest. Pinned so a future change that does move it fails loudly.
    const { digest, documents } = testSplitDigest(LABELS);
    expect(documents).toBe(2);
    expect(digest).toBe('d85df328a2f240762f89f73a75cef15a60c5deefc87a0134bd86eccd10122a78');
  });

  it('writes a file whose only test_reads line is the counter', () => {
    const path = scratchSeal();
    writeSeal({ labels: LABELS, provenance: 'synthetic', sealedAt: '2026-07-29T00:00:00.000Z' }, path);

    const lines = readFileSync(path, 'utf8')
      .split('\n')
      .filter((line) => line.includes('test_reads'));
    expect(lines).toEqual(['test_reads: 0']);

    rmSync(path, { force: true });
  });

  it('carries the read counter forward when the corpus is re-sealed', () => {
    const path = scratchSeal();
    writeSeal({ labels: LABELS, provenance: 'synthetic', sealedAt: 'first' }, path);
    recordSealRead('2026-07-29T09:00:00.000Z', path);
    recordSealRead('2026-07-29T10:00:00.000Z', path);
    expect(readSeal(path).reads).toBe(2);

    // Regenerating the corpus changes the digest but must not reset the counter.
    writeSeal({ labels: [...LABELS, label('d', 'test')], provenance: 'synthetic', sealedAt: 'second' }, path);
    const after = readSeal(path);
    expect(after.reads).toBe(2);
    expect(after.readLog).toHaveLength(2);
    expect(after.test_split_documents).toBe(3);

    rmSync(path, { force: true });
  });

  it('records who opened it and when', () => {
    const path = scratchSeal();
    writeSeal({ labels: LABELS, provenance: 'synthetic', sealedAt: 'first' }, path);
    recordSealRead('2026-07-29T09:00:00.000Z', path);
    expect(readFileSync(path, 'utf8')).toContain('2026-07-29T09:00:00.000Z');
    expect(readFileSync(path, 'utf8')).toContain(SEAL_FLAG);
    rmSync(path, { force: true });
  });

  it('treats a missing seal as an unread one rather than an error', () => {
    const path = join(mkdtempSync(join(tmpdir(), 'seal-')), 'absent.md');
    expect(readSeal(path).reads).toBe(0);
  });
});

describe('the guard', () => {
  const seal = { ...readSeal(join(tmpdir(), 'definitely-absent-seal.md')) };

  it('refuses the test split without the flag, naming the read count', () => {
    const refusal = sealRefusal('test', false, seal);
    expect(refusal).not.toBeNull();
    expect(refusal).toContain('test_reads');
    expect(refusal).toContain(SEAL_FLAG);
  });

  it('allows the test split when the flag is passed', () => {
    expect(sealRefusal('test', true, seal)).toBeNull();
  });

  it('never gets in the way of the dev split', () => {
    expect(sealRefusal('dev', false, seal)).toBeNull();
  });
});

describe('a corrupted seal file', () => {
  it('reads missing fields as absent rather than crashing', () => {
    const path = scratchSeal();
    writeFileSync(path, '# not a seal at all\n', 'utf8');
    const seal = readSeal(path);
    expect(seal.reads).toBe(0);
    expect(seal.test_split_sha256).toBe('');
    rmSync(path, { force: true });
  });
});
