import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertManifestReplaceable,
  manifestProvenance,
  ManifestNotSynthetic,
  readManifest,
  writeManifest,
  type Manifest,
} from './manifest.ts';

/**
 * N1: `manifest.json` is the list of documents the evaluation is about, and
 * post-run item P2 has a person curate it by hand *before* the first label is
 * written. Until N1 the only guard in the repo asked `golden/labels.jsonl`, so
 * for the whole of that window `pnpm demo` regenerated over the curated list
 * without refusing.
 *
 * These tests pin the manifest's own answer to the question, including the case
 * where it will not give one.
 */

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'manifest-guard-'));
  scratch.push(dir);
  return join(dir, 'manifest.json');
}

const SYNTHETIC: Manifest = {
  version: 1,
  provenance: 'synthetic',
  generated_by: 'pnpm generate:corpus --count=1 --seed=1',
  documents: [],
};

function write(path: string, value: unknown): void {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', 'utf8');
}

describe('manifestProvenance', () => {
  it('distinguishes absent from unreadable — a clean clone has nothing to protect', () => {
    const path = scratchPath();
    expect(manifestProvenance(path)).toBe('absent');

    write(path, SYNTHETIC);
    expect(manifestProvenance(path)).toBe('synthetic');

    write(path, { ...SYNTHETIC, provenance: 'human' });
    expect(manifestProvenance(path)).toBe('human');
  });

  it('reads a manifest whose rows are malformed — the question is asked raw', () => {
    const path = scratchPath();
    write(path, { version: 9, provenance: 'human', documents: [{ nonsense: true }] });

    // `ManifestSchema` would reject this outright; the guard must still be able
    // to see that a person curated it.
    expect(() => readManifest(path)).toThrow();
    expect(manifestProvenance(path)).toBe('human');
  });

  it('is unknown for a file that will not say, including invalid JSON', () => {
    const path = scratchPath();
    write(path, { version: 1, generated_by: 'an older checkout', documents: [] });
    expect(manifestProvenance(path)).toBe('unknown');

    writeFileSync(path, '{ truncated', 'utf8');
    expect(manifestProvenance(path)).toBe('unknown');
  });
});

describe('assertManifestReplaceable', () => {
  it('permits a synthetic corpus and an absent one', () => {
    const path = scratchPath();
    expect(() => assertManifestReplaceable(path)).not.toThrow();

    write(path, SYNTHETIC);
    expect(() => assertManifestReplaceable(path)).not.toThrow();
  });

  it('refuses a curated corpus, naming the file and the escape hatch', () => {
    const path = scratchPath();
    write(path, { ...SYNTHETIC, provenance: 'human' });

    expect(() => assertManifestReplaceable(path)).toThrow(ManifestNotSynthetic);
    expect(() => assertManifestReplaceable(path)).toThrow(/--overwrite-human-corpus/);
    expect(() => assertManifestReplaceable(path)).toThrow(/manifest\.json/);
    expect(() => assertManifestReplaceable(path)).toThrow(/nothing has been written/);
  });

  it('refuses a manifest that will not state its provenance', () => {
    const path = scratchPath();
    write(path, { version: 1, generated_by: 'an older checkout', documents: [] });

    // "I could not read it" is not evidence that destroying it is safe — the
    // same reasoning as LabelsNotSynthetic's `unreadable_rows`.
    expect(() => assertManifestReplaceable(path)).toThrow(ManifestNotSynthetic);
    try {
      assertManifestReplaceable(path);
      expect.unreachable();
    } catch (error) {
      expect((error as ManifestNotSynthetic).reason).toBe('unreadable_manifest');
      expect((error as ManifestNotSynthetic).message).toMatch(/"provenance": "synthetic"/);
    }
  });

  it('yields to an explicit flag, and only to an explicit flag', () => {
    const path = scratchPath();
    write(path, { ...SYNTHETIC, provenance: 'human' });

    expect(() => assertManifestReplaceable(path, true)).not.toThrow();
    expect(() => assertManifestReplaceable(path, false)).toThrow(ManifestNotSynthetic);
  });
});

describe('writeManifest', () => {
  it('carries the refusal, so a future caller inherits it without remembering', () => {
    const path = scratchPath();
    write(path, { ...SYNTHETIC, provenance: 'human', generated_by: 'hand-curated, 40 real URLs' });
    const before = readFileSync(path);

    expect(() => writeManifest(SYNTHETIC, path)).toThrow(ManifestNotSynthetic);
    expect(readFileSync(path).equals(before)).toBe(true);

    writeManifest(SYNTHETIC, path, true);
    expect(readManifest(path).provenance).toBe('synthetic');
  });
});

describe('ManifestSchema', () => {
  it('requires provenance rather than defaulting it', () => {
    const path = scratchPath();
    write(path, { version: 1, generated_by: 'no provenance stated', documents: [] });

    // A default would be the whole bug back again: a hand-curated manifest that
    // omits the field would read as replaceable.
    expect(() => readManifest(path)).toThrow(/provenance/);
  });

  it('reads the round trip the generator writes', () => {
    const path = scratchPath();
    writeManifest(SYNTHETIC, path);
    expect(readManifest(path)).toEqual(SYNTHETIC);
  });
});
