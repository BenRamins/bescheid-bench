import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GoldenLabelSchema, type GoldenLabel } from '../contracts/label.ts';
import {
  LabelSchemaViolation,
  LabelsNotSynthetic,
  assertLabelsReplaceable,
  labelsProvablySynthetic,
  readLabels,
  writeLabels,
} from './labels.ts';

/**
 * R1 — the chokepoint that refuses to overwrite human ground truth.
 *
 * `golden/labels.jsonl` is the only file in this repo that cannot be
 * regenerated: once a person has read a real Bescheid and written down what it
 * says, that work is gone if a tool overwrites the row. Run-1 decision 11 says
 * the agent never writes a `human` label; this is the mechanism that makes the
 * decision hold against a stray `pnpm demo`.
 *
 * The audit is deliberately fail-closed. A half-hand-edited file — one line
 * mid-edit, one line with a provenance nobody has heard of — refuses too, because
 * "I could not read it" is not evidence that it is safe to destroy.
 */

const scratch: string[] = [];

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tmpLabelsPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'labels-guard-'));
  scratch.push(dir);
  return join(dir, 'labels.jsonl');
}

function label(docId: string, provenance: 'synthetic' | 'human'): GoldenLabel {
  return {
    doc_id: docId,
    sha256: 'a'.repeat(64),
    source_url: `file:data/source/${docId}.pdf`,
    doctype: 'grundsteuer_messbetrag',
    split: 'dev',
    fields: {
      issuing_authority: 'Finanzamt München',
      aktenzeichen: '123/456/78901',
      bescheid_date: '2024-03-04',
    },
    expected_deadline: '2024-04-08',
    label_version: 'v1',
    labelled_at: '2024-01-01T00:00:00.000Z',
    provenance,
  };
}

function writeLines(path: string, lines: string[]): void {
  writeFileSync(path, lines.join('\n') + '\n', 'utf8');
}

describe('assertLabelsReplaceable', () => {
  it('allows a file every one of whose rows is synthetic', () => {
    const path = tmpLabelsPath();
    writeLabels([label('syn-1-000', 'synthetic'), label('syn-1-001', 'synthetic')], path);
    expect(() => assertLabelsReplaceable(path)).not.toThrow();
  });

  it('allows a missing file — a clean clone has nothing to protect', () => {
    expect(() => assertLabelsReplaceable(join(tmpLabelsPath(), 'nope.jsonl'))).not.toThrow();
  });

  it('refuses over a human row and leaves the file byte-identical', () => {
    const path = tmpLabelsPath();
    writeLabels([label('syn-1-000', 'synthetic'), label('real-0001', 'human')], path);
    const before = readFileSync(path);

    expect(() => assertLabelsReplaceable(path)).toThrow(LabelsNotSynthetic);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('names the path, the offending line, the decision and the escape hatch', () => {
    const path = tmpLabelsPath();
    writeLines(path, [
      JSON.stringify(label('syn-1-000', 'synthetic')),
      JSON.stringify(label('real-0001', 'human')),
    ]);

    let thrown: unknown;
    try {
      assertLabelsReplaceable(path);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(LabelsNotSynthetic);
    const error = thrown as LabelsNotSynthetic;
    expect(error.name).toBe('LabelsNotSynthetic');
    expect(error.path).toBe(path);
    expect(error.reason).toBe('human_rows');
    expect(error.message).toContain(path);
    expect(error.message).toContain('line 2');
    expect(error.message).toContain('decision 11');
    expect(error.message).toContain('nothing has been written');
    expect(error.message).toContain('--overwrite-human-labels');
  });

  it('fails closed on a line it cannot parse, naming the line number', () => {
    const path = tmpLabelsPath();
    writeLines(path, [
      JSON.stringify(label('syn-1-000', 'synthetic')),
      JSON.stringify(label('syn-1-001', 'synthetic')),
      '{ "doc_id": "half-edited", ',
    ]);

    let thrown: unknown;
    try {
      assertLabelsReplaceable(path);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(LabelsNotSynthetic);
    expect((thrown as LabelsNotSynthetic).reason).toBe('unreadable_rows');
    expect((thrown as LabelsNotSynthetic).message).toContain('line 3');
  });

  it('fails closed on a provenance it does not recognise', () => {
    const path = tmpLabelsPath();
    writeLines(path, [
      JSON.stringify({ ...label('syn-1-000', 'synthetic'), provenance: 'imported' }),
    ]);

    expect(() => assertLabelsReplaceable(path)).toThrow(LabelsNotSynthetic);
    expect(() => assertLabelsReplaceable(path)).toThrow(/line 1/);
  });

  it('reads CRLF line endings the same way, so a hand edit on Windows still refuses', () => {
    const path = tmpLabelsPath();
    writeFileSync(
      path,
      [JSON.stringify(label('syn-1-000', 'synthetic')), JSON.stringify(label('real-0001', 'human'))]
        .join('\r\n') + '\r\n',
      'utf8',
    );
    expect(() => assertLabelsReplaceable(path)).toThrow(/line 2/);
  });

  it('proceeds when the caller opts in explicitly', () => {
    const path = tmpLabelsPath();
    writeLabels([label('real-0001', 'human')], path);
    expect(() => assertLabelsReplaceable(path, true)).not.toThrow();
  });
});

describe('readLabels — AMT-54', () => {
  it('throws a named LabelSchemaViolation, not a bare Error, on a row that fails GoldenLabelSchema', () => {
    const path = tmpLabelsPath();
    writeLines(path, [JSON.stringify({ ...label('syn-1-000', 'synthetic'), label_version: 1 })]);

    let thrown: unknown;
    try {
      readLabels(path);
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(LabelSchemaViolation);
    const error = thrown as LabelSchemaViolation;
    expect(error.name).toBe('LabelSchemaViolation');
    expect(error.path).toBe(path);
    expect(error.line).toBe(1);
    expect(error.message).toContain(path);
    expect(error.message).toContain('line 1');
  });
});

/**
 * N5. `corpusIsProvablySynthetic` (`src/llm/fixture.ts`) asks this instead of
 * `readLabels()`, so a half-edited `labels.jsonl` — the normal state of that
 * file while post-run item P2 labelling is under way — cannot crash the
 * `FixtureAdapter` constructor just to answer a boolean it has no bearing on.
 */
describe('labelsProvablySynthetic — N5', () => {
  it('is true when every row is synthetic', () => {
    const path = tmpLabelsPath();
    writeLabels([label('syn-1-000', 'synthetic'), label('syn-1-001', 'synthetic')], path);
    expect(labelsProvablySynthetic(path)).toBe(true);
  });

  it('is true for a missing file — a clean clone has nothing to disqualify it', () => {
    expect(labelsProvablySynthetic(join(tmpLabelsPath(), 'nope.jsonl'))).toBe(true);
  });

  it('is false when a row says human', () => {
    const path = tmpLabelsPath();
    writeLabels([label('syn-1-000', 'synthetic'), label('real-0001', 'human')], path, true);
    expect(labelsProvablySynthetic(path)).toBe(false);
  });

  it('fails closed on a line it cannot parse — same reasoning as assertLabelsReplaceable', () => {
    const path = tmpLabelsPath();
    writeLines(path, [JSON.stringify(label('syn-1-000', 'synthetic')), '{ "doc_id": "half-edited", ']);
    expect(labelsProvablySynthetic(path)).toBe(false);
  });

  it('fails closed on a provenance it does not recognise', () => {
    const path = tmpLabelsPath();
    writeLines(path, [JSON.stringify({ ...label('syn-1-000', 'synthetic'), provenance: 'imported' })]);
    expect(labelsProvablySynthetic(path)).toBe(false);
  });

  it('does not require full schema validity — the AMT-54 repro (label_version: 1) still counts as synthetic', () => {
    const path = tmpLabelsPath();
    writeLines(path, [JSON.stringify({ ...label('syn-1-000', 'synthetic'), label_version: 1 })]);

    expect(labelsProvablySynthetic(path)).toBe(true);
    // readLabels() on the very same file still catches it — full validation
    // still happens for a caller that actually needs valid rows back.
    expect(() => readLabels(path)).toThrow(LabelSchemaViolation);
  });
});

describe('writeLabels', () => {
  it('refuses to replace human rows, so the only labels writer is itself a guard', () => {
    const path = tmpLabelsPath();
    writeLabels([label('real-0001', 'human')], path, true);
    const before = readFileSync(path);

    expect(() => writeLabels([label('syn-1-000', 'synthetic')], path)).toThrow(LabelsNotSynthetic);
    expect(readFileSync(path).equals(before)).toBe(true);
  });

  it('writes over its own synthetic output without being asked twice', () => {
    const path = tmpLabelsPath();
    writeLabels([label('syn-1-000', 'synthetic')], path);
    writeLabels([label('syn-1-000', 'synthetic'), label('syn-1-001', 'synthetic')], path);
    expect(readLabels(path).map((l) => l.doc_id)).toEqual(['syn-1-000', 'syn-1-001']);
  });

  it('round-trips a synthetic label byte-identically, and deadline_unlabelled never appears', () => {
    const path = tmpLabelsPath();
    writeLabels([label('syn-1-000', 'synthetic')], path);
    const before = readFileSync(path, 'utf8');
    expect(before).not.toContain('deadline_unlabelled');

    // Read the parsed rows back and write them again — the key must stay
    // absent rather than materialise as `false`, or every existing row's
    // seal digest would move the moment this schema field was added.
    writeLabels(readLabels(path), path);
    expect(readFileSync(path, 'utf8')).toBe(before);
  });
});

describe('the deadline_unlabelled marker — AMT-44', () => {
  function humanLabel(overrides: Partial<GoldenLabel> = {}): GoldenLabel {
    return { ...label('real-0001', 'human'), ...overrides };
  }

  it('is accepted on a human row whose deadline is null', () => {
    const candidate = humanLabel({ expected_deadline: null, deadline_unlabelled: true });
    expect(GoldenLabelSchema.safeParse(candidate).success).toBe(true);
  });

  it('is rejected on a synthetic row — the generator always knows the deadline', () => {
    const candidate = {
      ...humanLabel({ expected_deadline: null, deadline_unlabelled: true }),
      provenance: 'synthetic' as const,
    };
    expect(GoldenLabelSchema.safeParse(candidate).success).toBe(false);
  });

  it('is rejected when paired with a non-null expected_deadline — a contradiction', () => {
    const candidate = humanLabel({ expected_deadline: '2025-04-14', deadline_unlabelled: true });
    expect(GoldenLabelSchema.safeParse(candidate).success).toBe(false);
  });

  it('is rejected when doctype is unknown — nothing to label is not the same as not labelled yet', () => {
    const candidate = humanLabel({
      doctype: 'unknown',
      fields: null,
      expected_deadline: null,
      deadline_unlabelled: true,
    });
    expect(GoldenLabelSchema.safeParse(candidate).success).toBe(false);
  });

  it('still rejects a null deadline with no marker at all', () => {
    const candidate = humanLabel({ expected_deadline: null });
    expect(GoldenLabelSchema.safeParse(candidate).success).toBe(false);
  });
});
