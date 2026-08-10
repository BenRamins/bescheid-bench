import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FixtureAdapter, promptHash, readFixture, writeFixture } from './fixture.ts';
import { deriveAktenzeichen, deriveAuthority, deriveBescheidDate } from './derive.ts';
import { DOCUMENT_END, DOCUMENT_START, LlmUnavailable, documentFromPrompt } from './types.ts';

const SCHEMA = {
  type: 'object',
  properties: {
    issuing_authority: { type: 'string' },
    aktenzeichen: { type: 'string' },
    bescheid_date: { type: 'string' },
  },
  required: ['issuing_authority', 'aktenzeichen', 'bescheid_date'],
  additionalProperties: false,
};

const PAGE = [
  'Finanzamt Köln-Süd',
  'Abteilung Grundsteuer',
  'Rolshover Straße 305, 51105 Köln',
  'Bescheiddatum: 23.04.2025',
  'Aktenzeichen: 068/297/43699',
  'Bescheid über den Grundsteuermessbetrag',
  'Fällig am: 21.05.2025 (Zahlungsziel, nicht das Bescheiddatum)',
].join('\n');

const promptFor = (page: string): string =>
  `Extrahiere die Felder.\n\n${DOCUMENT_START}\n${page}\n${DOCUMENT_END}\n`;

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'fixtures-'));
}

describe('the prompt-hash fixture store', () => {
  it('keys on the prompt and the schema together', () => {
    expect(promptHash('a', SCHEMA)).toBe(promptHash('a', SCHEMA));
    expect(promptHash('a', SCHEMA)).not.toBe(promptHash('b', SCHEMA));
    expect(promptHash('a', SCHEMA)).not.toBe(promptHash('a', { type: 'string' }));
  });

  it('round-trips a recorded response', () => {
    const dir = scratch();
    const record = writeFixture('a prompt', SCHEMA, { ok: true }, 'llama3.1:8b', dir);
    expect(readFixture(record.hash, dir)).toEqual(record);
    expect(record.prompt_excerpt).toBe('a prompt');
    rmSync(dir, { recursive: true, force: true });
  });

  it('replays a recorded response without deriving anything', async () => {
    const dir = scratch();
    const prompt = promptFor(PAGE);
    writeFixture(prompt, SCHEMA, { issuing_authority: 'recorded answer' }, 'llama3.1:8b', dir);

    const completion = await new FixtureAdapter(dir).complete(prompt, SCHEMA);
    expect(completion.mode).toBe('fixture:recorded');
    expect(completion.model).toBe('llama3.1:8b');
    expect(completion.value).toEqual({ issuing_authority: 'recorded answer' });
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports an unrecorded prompt as derived, never as a model answer', async () => {
    const dir = scratch();
    const completion = await new FixtureAdapter(dir).complete(promptFor(PAGE), SCHEMA);
    expect(completion.mode).toBe('fixture:derived');
    expect(completion.model).toContain('not a model');
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses to derive an unrecorded prompt on a human-labelled corpus — R10', async () => {
    const dir = scratch();
    const adapter = new FixtureAdapter(dir, true);
    await expect(adapter.complete(promptFor(PAGE), SCHEMA)).rejects.toThrow(LlmUnavailable);
    rmSync(dir, { recursive: true, force: true });
  });

  it('still replays a recorded fixture on a human-labelled corpus — R10', async () => {
    const dir = scratch();
    const prompt = promptFor(PAGE);
    writeFixture(prompt, SCHEMA, { issuing_authority: 'recorded answer' }, 'llama3.1:8b', dir);

    const completion = await new FixtureAdapter(dir, true).complete(prompt, SCHEMA);
    expect(completion.mode).toBe('fixture:recorded');
    expect(completion.value).toEqual({ issuing_authority: 'recorded answer' });
    rmSync(dir, { recursive: true, force: true });
  });

  it('shapes a derived answer to whatever schema was asked for', async () => {
    const dir = scratch();
    const completion = await new FixtureAdapter(dir).complete(promptFor(PAGE), {
      type: 'object',
      properties: { ok: { type: 'boolean' }, count: { type: 'number' }, note: { type: 'string' } },
    });
    expect(completion.value).toEqual({ ok: true, count: 0, note: '' });
    rmSync(dir, { recursive: true, force: true });
  });
});

/**
 * N1. The tests above hand the refusal in as a constructor argument, which
 * proves the branch and not the trigger. What went wrong in practice was the
 * *default*: it asked `golden/labels.jsonl` alone, so through P2's fetch-and-
 * first-pass window — real documents on disk, no human label yet — derivation
 * fired on every one of them and stamped a confidence on the result.
 */
describe('what the default sentinel reads', () => {
  const roots: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  /** A ground-truth tree with a manifest of the given provenance and no labels. */
  function groundTruth(provenance: 'synthetic' | 'human' | 'unstated'): void {
    const root = mkdtempSync(join(tmpdir(), 'fixture-sentinel-'));
    roots.push(root);
    vi.stubEnv('GROUND_TRUTH_DIR', root);
    writeFileSync(
      join(root, 'manifest.json'),
      JSON.stringify({
        version: 1,
        ...(provenance === 'unstated' ? {} : { provenance }),
        generated_by: 'a test',
        documents: [],
      }) + '\n',
      'utf8',
    );
  }

  it('derives against a synthetic corpus, as it always has', async () => {
    const dir = scratch();
    groundTruth('synthetic');
    const completion = await new FixtureAdapter(dir).complete(promptFor(PAGE), SCHEMA);
    expect(completion.mode).toBe('fixture:derived');
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses against a curated corpus that has not been labelled yet', async () => {
    const dir = scratch();
    groundTruth('human');
    await expect(new FixtureAdapter(dir).complete(promptFor(PAGE), SCHEMA)).rejects.toThrow(
      LlmUnavailable,
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it('refuses against a manifest that will not state its provenance', async () => {
    const dir = scratch();
    groundTruth('unstated');
    await expect(new FixtureAdapter(dir).complete(promptFor(PAGE), SCHEMA)).rejects.toThrow(
      LlmUnavailable,
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it('still replays a recorded fixture against a curated corpus', async () => {
    const dir = scratch();
    groundTruth('human');
    const prompt = promptFor(PAGE);
    writeFixture(prompt, SCHEMA, { issuing_authority: 'recorded answer' }, 'llama3.1:8b', dir);

    const completion = await new FixtureAdapter(dir).complete(prompt, SCHEMA);
    expect(completion.mode).toBe('fixture:recorded');
    rmSync(dir, { recursive: true, force: true });
  });
});

/**
 * N5 / AMT-54. The default sentinel used to ask `readLabels()`, which fully
 * validates every row against `GoldenLabelSchema` and throws a bare `Error`
 * on the first one that fails. A `labels.jsonl` mid-hand-edit — the normal
 * state of that file for the whole of post-run item P2 — crashed the
 * constructor before a single prompt was ever completed. The repro was
 * `label_version: 1` instead of `'1'`.
 */
describe('a half-edited labels.jsonl does not crash construction — AMT-54', () => {
  const roots: string[] = [];

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function groundTruthRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'fixture-sentinel-'));
    roots.push(root);
    vi.stubEnv('GROUND_TRUTH_DIR', root);
    return root;
  }

  function labelsFile(root: string, line: string): void {
    const dir = join(root, 'golden');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'labels.jsonl'), line + '\n', 'utf8');
  }

  it('does not throw on a row that is valid JSON but fails GoldenLabelSchema', () => {
    const root = groundTruthRoot();
    labelsFile(root, JSON.stringify({ doc_id: 'syn-1-000', label_version: 1, provenance: 'synthetic' }));

    const dir = scratch();
    expect(() => new FixtureAdapter(dir)).not.toThrow();
    rmSync(dir, { recursive: true, force: true });
  });

  it('still derives — a row invalid on some other field does not disqualify a synthetic corpus', async () => {
    const root = groundTruthRoot();
    labelsFile(root, JSON.stringify({ doc_id: 'syn-1-000', label_version: 1, provenance: 'synthetic' }));

    const dir = scratch();
    const completion = await new FixtureAdapter(dir).complete(promptFor(PAGE), SCHEMA);
    expect(completion.mode).toBe('fixture:derived');
    rmSync(dir, { recursive: true, force: true });
  });

  it('does not throw on a row that is not valid JSON at all, but still refuses to derive', async () => {
    const root = groundTruthRoot();
    labelsFile(root, '{ "doc_id": "half-edited", ');

    const dir = scratch();
    expect(() => new FixtureAdapter(dir)).not.toThrow();
    await expect(new FixtureAdapter(dir).complete(promptFor(PAGE), SCHEMA)).rejects.toThrow(
      LlmUnavailable,
    );
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('the deterministic derivation', () => {
  it('recovers the document text from a rendered prompt', () => {
    expect(documentFromPrompt(promptFor(PAGE))).toBe(PAGE);
    expect(documentFromPrompt('no markers here')).toBe('');
  });

  it('keeps a department suffix that wrapped onto its own line', () => {
    expect(deriveAuthority(PAGE)).toBe('Finanzamt Köln-Süd - Abteilung Grundsteuer');
  });

  it('keeps a department suffix printed on one line', () => {
    expect(deriveAuthority('Stadt Leipzig - Amt für Stadtreinigung\nMartin-Luther-Ring 4')).toBe(
      'Stadt Leipzig - Amt für Stadtreinigung',
    );
  });

  it('returns an empty authority rather than guessing at an unknown letterhead', () => {
    expect(deriveAuthority('Behörde für irgendwas\nIrgendwo 1')).toBe('');
  });

  it('reads the Aktenzeichen verbatim, spaces included', () => {
    expect(deriveAktenzeichen(PAGE)).toBe('068/297/43699');
    expect(deriveAktenzeichen('Aktenzeichen: 143 271 50815\nweiter')).toBe('143 271 50815');
  });

  it('takes the Bescheiddatum and never the payment due date', () => {
    expect(deriveBescheidDate(PAGE)).toBe('23.04.2025');
    expect(deriveBescheidDate('Fällig am: 21.05.2025\nBescheiddatum: 23.04.2025')).toBe('23.04.2025');
    // With no labelled Bescheiddatum, a payment line is still skipped.
    expect(deriveBescheidDate('Fällig am: 21.05.2025\nirgendwo 01.02.2025')).toBe('01.02.2025');
  });

  it('returns an empty date rather than inventing one', () => {
    expect(deriveBescheidDate('kein Datum hier')).toBe('');
  });

  it('is deterministic', async () => {
    const dir = scratch();
    const adapter = new FixtureAdapter(dir);
    const a = await adapter.complete(promptFor(PAGE), SCHEMA);
    const b = await adapter.complete(promptFor(PAGE), SCHEMA);
    expect(a.value).toEqual(b.value);
    rmSync(dir, { recursive: true, force: true });
  });
});
