import { writeFileSync } from 'node:fs';
import { installStreamGuards, outLine } from '../src/meta/cli.ts';
import { readmeNumbers, runNumbersPath } from '../src/meta/readme-numbers.ts';

installStreamGuards();

/**
 * `pnpm readme:numbers` — R6.T3.
 *
 * Recomputes every figure README.md is allowed to state, from the live run
 * records, and writes them to the committed `run-numbers.json`.
 *
 * The README is checked against that file rather than against whatever is in
 * `$DATA_DIR`, which is what makes the check reproducible from a clean clone:
 * `pnpm test` points `$DATA_DIR` at a disposable fixture tree, and a README
 * pinned to *that* would be pinned to a different corpus.
 *
 * Run it after a pipeline pass whose numbers should reach the README. It is a
 * separate command on purpose — a figure reaching the README is a decision, not
 * a side effect.
 */

const numbers = readmeNumbers();
writeFileSync(runNumbersPath(), JSON.stringify(numbers, null, 2) + '\n', 'utf8');
outLine(`written ${runNumbersPath()}`);
outLine(JSON.stringify(numbers, null, 2));
