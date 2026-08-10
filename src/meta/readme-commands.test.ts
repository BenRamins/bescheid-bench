import { existsSync, readFileSync } from 'node:fs';
import { fieldRow, readCommittedNumbers } from './readme-numbers.ts';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from './env.ts';

/**
 * F9 acceptance criteria 3 and 4, plus the README's own promises.
 *
 * A README that documents a command which does not exist is worse than no
 * README: it costs a reader their first minute and their trust in the second.
 */

const README = readFileSync(join(repoRoot, 'README.md'), 'utf8');
const WORKFLOW_PATH = join(repoRoot, '.github', 'workflows', 'eval.yml');
const SCRIPTS = Object.keys(
  (JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as { scripts: object }).scripts,
);

/**
 * pnpm's own subcommands, which are not package.json scripts. `install` is the
 * only one this project's docs use.
 */
const PNPM_BUILTINS = new Set(['install']);

/** Every `pnpm <something>` the README mentions, normalised to a script name. */
function commandsInReadme(): string[] {
  const found = new Set<string>();
  for (const match of README.matchAll(/`pnpm(?: run)? ([a-z][a-z0-9:-]*)/g)) {
    if (!PNPM_BUILTINS.has(match[1]!)) found.add(match[1]!);
  }
  return [...found].sort();
}

describe('the README quickstart', () => {
  it('is at most five commands', () => {
    const quickstart = README.slice(
      README.indexOf('## Quickstart'),
      README.indexOf('## ⚠️'),
    );
    const steps = [...quickstart.matchAll(/^\| \d+ \| `/gm)];
    expect(steps.length).toBeGreaterThan(0);
    expect(steps.length).toBeLessThanOrEqual(5);
  });

  /**
   * Was: "puts the synthetic-corpus caveat above the metrics", asserting the
   * heading *The corpus is synthetic, and so are the numbers* appeared before
   * `## Metrics`.
   *
   * R6.T2 deleted that heading, because by run 2 it was **false** — two of the
   * three corpora are real and their ground truth was written by other people.
   * The obligation it encoded is real and survives in a stronger form: each
   * corpus states the origin of its own ground truth on its own first line, and
   * the synthetic caveat sits with the synthetic block rather than over
   * everything.
   */
  it('caveats each corpus where it is reported, not once over all of them', () => {
    const syntheticCaveat = README.indexOf('measures **the harness**');
    // Derived, never typed. An earlier version of this assertion hardcoded
    // `| issuing_authority | 0.714` and broke the moment the figure moved —
    // which is precisely the failure mode R6.T3 exists to prevent, reproduced
    // inside the test meant to guard against it.
    const numbers = readCommittedNumbers();
    if (numbers === null) throw new Error('run-numbers.json is missing');
    const syntheticTable = README.indexOf(
      fieldRow('issuing_authority', numbers.synthetic.issuing_authority!),
    );
    expect(syntheticCaveat).toBeGreaterThan(-1);
    expect(syntheticTable).toBeGreaterThan(-1);
    expect(syntheticCaveat).toBeLessThan(syntheticTable);

    // And the claim that replaced the deleted heading is the true one.
    expect(README).not.toContain('The corpus is synthetic, and so are the numbers');
    expect(README).toContain('ground truth written by');
  });

  it('says "synthetic" at all', () => {
    expect(README.match(/synthetic/g)?.length ?? 0).toBeGreaterThanOrEqual(1);
  });

  it('opens with tables in the first forty lines', () => {
    const head = README.split('\n').slice(0, 40);
    expect(head.filter((line) => line.startsWith('|')).length).toBeGreaterThanOrEqual(3);
  });

  it('documents the backup story and the reset command', () => {
    expect(README).toContain('Backing it up');
    expect(README).toContain('golden/');
    expect(README).toContain('prompts/');
    expect(README).toContain('pnpm reset --yes');
  });

  /**
   * Was: "carries the local-to-Azure swap-point table", asserting the README
   * named Azure Document Intelligence and Azure OpenAI as the run-2 backends.
   *
   * **Run-2 locked decision 9 cancelled that outright** — a real local model
   * runs, so the local stack is the product rather than a substitute for one.
   * A README still promising hosted adapters would be describing a project this
   * one has explicitly stopped being.
   *
   * The obligation the assertion encoded is real and is kept: the adapter
   * boundaries are still named, still one file each, and the table now records
   * which of them have *actually been swapped* — which is the only evidence an
   * interface is the right shape.
   */
  it('carries the adapter swap-point table, without promising a hosted backend', () => {
    expect(README).toContain('Swap point');
    expect(README).toContain('OcrAdapter');
    expect(README).toContain('LlmAdapter');
    // Locked decision 9, stated where a reader looking for Azure will land.
    expect(README).toContain('Run 2 cancelled that');
    expect(README).toMatch(/no cloud SDK in `package\.json`/);
  });
});

// F9 acceptance criterion 3.
describe('every command the README names', () => {
  it('exists in package.json', () => {
    const missing = commandsInReadme().filter((command) => !SCRIPTS.includes(command));
    expect(missing).toEqual([]);
  });

  it('covers the commands the demo script walks', () => {
    for (const command of ['demo', 'eval', 'explain', 'queue', 'test', 'reset', 'smoke']) {
      expect(SCRIPTS).toContain(command);
      expect(README).toContain(`pnpm ${command}`);
    }
  });
});

// F9 acceptance criterion 4.
describe('the CI workflow', () => {
  const workflow = existsSync(WORKFLOW_PATH) ? readFileSync(WORKFLOW_PATH, 'utf8') : '';

  it('exists', () => {
    expect(workflow).not.toBe('');
  });

  it('never references the test split', () => {
    expect(workflow.match(/split=test/g)).toBeNull();
    expect(workflow.match(/i-am-reading-the-seal/g)).toBeNull();
  });

  it('evaluates the dev split', () => {
    expect(workflow).toContain('--split=dev');
  });

  it('only runs commands that exist', () => {
    const commands = new Set<string>();
    for (const match of workflow.matchAll(/run: pnpm(?: run)? ([a-z][a-z0-9:-]*)/g)) {
      if (!PNPM_BUILTINS.has(match[1]!)) commands.add(match[1]!);
    }
    expect([...commands].filter((command) => !SCRIPTS.includes(command))).toEqual([]);
  });

  it('runs offline, with fixtures and no network dependency on a model', () => {
    expect(workflow).toContain('LLM_ADAPTER: fixture');
  });

  it('fails the build if the seal was opened', () => {
    expect(workflow).toContain('test_reads: 0');
  });
});
