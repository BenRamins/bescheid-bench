import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { GoldenLabel } from '../contracts/label.ts';
import { repoPaths } from '../meta/config.ts';

/**
 * The seal — F1 spec rule 6.
 *
 * `golden/SEAL.md` records when the test split was sealed, the SHA-256 of its
 * concatenated sorted label lines, and how many times it has been read. The
 * counter is the whole mechanism: it lets someone reading a metric months later
 * tell how often the test split influenced a decision.
 *
 * Nothing here resets the counter. Re-sealing after the corpus is regenerated
 * carries it forward.
 */

export const SEAL_FLAG = '--i-am-reading-the-seal';

export interface Seal {
  sealed_at: string;
  test_split_sha256: string;
  test_split_documents: number;
  provenance: string;
  /** Times the test split has been read through `eval --split=test`. */
  reads: number;
  readLog: string[];
}

const EMPTY_SEAL: Seal = {
  sealed_at: 'never',
  test_split_sha256: '',
  test_split_documents: 0,
  provenance: 'none',
  reads: 0,
  readLog: [],
};

/** SHA-256 over the test-split label lines, sorted by doc_id and newline-joined. */
export function testSplitDigest(labels: readonly GoldenLabel[]): {
  digest: string;
  documents: number;
} {
  const lines = labels
    .filter((label) => label.split === 'test')
    .map((label) => label.doc_id)
    .sort()
    .map((docId) => {
      const label = labels.find((l) => l.doc_id === docId)!;
      return JSON.stringify(label);
    });
  return {
    digest: createHash('sha256').update(lines.join('\n'), 'utf8').digest('hex'),
    documents: lines.length,
  };
}

function field(source: string, name: string): string | undefined {
  const match = new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(source);
  return match?.[1]?.trim();
}

export function readSeal(path: string = repoPaths.seal): Seal {
  if (!existsSync(path)) return { ...EMPTY_SEAL };
  const source = readFileSync(path, 'utf8');
  const readLog = source
    .split(/\r?\n/)
    .filter((line) => line.startsWith('- read '))
    .map((line) => line.slice(2));
  return {
    sealed_at: field(source, 'sealed_at') ?? EMPTY_SEAL.sealed_at,
    test_split_sha256: field(source, 'test_split_sha256') ?? '',
    test_split_documents: Number(field(source, 'test_split_documents') ?? 0),
    provenance: field(source, 'provenance') ?? 'none',
    reads: Number(field(source, 'test_reads') ?? 0),
    readLog,
  };
}

export function renderSeal(seal: Seal): string {
  const log =
    seal.readLog.length === 0
      ? '_The test split has not been opened._\n'
      : seal.readLog.map((entry) => `- ${entry}`).join('\n') + '\n';

  return `# SEAL — the test split of \`golden/labels.jsonl\`

sealed_at: ${seal.sealed_at}
test_split_sha256: ${seal.test_split_sha256}
test_split_documents: ${seal.test_split_documents}
provenance: ${seal.provenance}
test_reads: ${seal.reads}

## What this file is for

The test split exists to be read **once**, by a human, after a decision has
already been made on the dev split. \`pnpm eval --split=test\` refuses to run
without \`${SEAL_FLAG}\`, and increments the counter above when
the flag is passed.

The counter is the mechanism. A number computed from a split that has been read
twenty times is a number that has been tuned against, whatever the intention was.
Tooling only ever increases the counter — re-sealing after the corpus is
regenerated carries it forward. Resetting it is a human act, and one that should
be explained in the commit that does it.

The digest above covers the test-split label lines, sorted by \`doc_id\` and
newline-joined. If it changes, the ground truth changed, and every number
previously computed against it is stale.

## Read history

${log}`;
}

export interface SealInput {
  labels: readonly GoldenLabel[];
  provenance: string;
  sealedAt: string;
}

/** (Re)write the seal, carrying the existing read counter and log forward. */
export function writeSeal(input: SealInput, path: string = repoPaths.seal): Seal {
  const previous = readSeal(path);
  const { digest, documents } = testSplitDigest(input.labels);
  const seal: Seal = {
    sealed_at: input.sealedAt,
    test_split_sha256: digest,
    test_split_documents: documents,
    provenance: input.provenance,
    reads: previous.reads,
    readLog: previous.readLog,
  };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, renderSeal(seal), 'utf8');
  return seal;
}

/**
 * Record a deliberate read of the test split. Only ever increments.
 *
 * `surface` names where the read happened — `pnpm eval --split=test` leaves
 * it unset (the log line is unchanged from before this parameter existed, so
 * `seal.test.ts` keeps passing unmodified); the operator console (OC-05)
 * passes `'console'`, so a read triggered through the browser is
 * distinguishable in the log from one triggered at the CLI.
 */
export function recordSealRead(at: string, path: string = repoPaths.seal, surface?: string): Seal {
  const seal = readSeal(path);
  const suffix = surface === undefined ? '' : ` — surface: ${surface}`;
  const updated: Seal = {
    ...seal,
    reads: seal.reads + 1,
    readLog: [...seal.readLog, `read ${seal.reads + 1} at ${at} via \`${SEAL_FLAG}\`${suffix}`],
  };
  writeFileSync(path, renderSeal(updated), 'utf8');
  return updated;
}

/**
 * The guard. Returns the refusal message when the test split is being read
 * without the flag, and `null` when the read is allowed.
 */
export function sealRefusal(split: string, flagPassed: boolean, seal: Seal): string | null {
  if (split !== 'test' || flagPassed) return null;
  return (
    `refusing to evaluate against the test split. The seal records test_reads: ${seal.reads}. ` +
    `Pass ${SEAL_FLAG} to read it deliberately — it is meant to be opened once, ` +
    `by a human, after the decision is already made on the dev split.`
  );
}
