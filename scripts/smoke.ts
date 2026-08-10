import { existsSync, readFileSync } from 'node:fs';
import { errLine, flagString, installStreamGuards, outLine, parseArgs } from '../src/meta/cli.ts';
import { readAllResults, resultPath } from '../src/extract/results.ts';
import { resolveConfig } from '../src/meta/config.ts';
import {
  asOutput,
  exits,
  firstStdoutLineContains,
  lastStdoutLineMatches,
  lineCountAtLeast,
  outputContains,
  parseStepRange,
  pipeLineCount,
  runStep,
  stdoutContains,
  stdoutMatches,
  type SmokeStep,
} from '../src/meta/smoke.ts';

/**
 * `pnpm smoke` — the seven steps of the 10-minute demo script,
 * walked in order with assertions on each.
 *
 * It starts from a clean state (`reset --yes`) so a green run means the demo
 * works from a fresh clone, not that it works on this machine's leftovers.
 */

installStreamGuards();

const args = parseArgs();
const wanted = parseStepRange(flagString(args, 'steps'));
const config = resolveConfig();
const fixtureOnly = process.env.LLM_ADAPTER === 'fixture';

errLine(
  `smoke: walking the demo script${fixtureOnly ? ' with LLM_ADAPTER=fixture' : ''}, ` +
    'from a clean state',
);

// Step 0 is not one of the seven: it is what makes the seven mean anything.
const reset = runStep({
  n: 0,
  title: 'clean state',
  command: ['pnpm', '--silent', 'reset', '--yes'],
  assertions: [exits(0), outputContains('kept')],
});
if (reset.failures.length > 0) {
  errLine(`smoke FAILED at the clean-state reset: ${reset.failures.join('; ')}`);
  process.exit(1);
}

// Step 1 has to run before the later steps can name a document.
const stepOne: SmokeStep = {
  n: 1,
  title: 'pnpm demo — one command generates the corpus and runs the pipeline',
  say: 'the corpus is synthetic so ground truth is known; the real corpus swaps in behind the same manifest',
  command: ['pnpm', '--silent', 'demo'],
  assertions: [
    exits(0),
    firstStdoutLineContains('synthetic'),
    lastStdoutLineMatches(/^\|.*\|$/, 'ends on a markdown table row'),
    outputContains('24 clean, 24 degraded, 3 adversarial'),
    outputContains('held for review at threshold'),
  ],
};

const results: { step: number; title: string; failures: string[]; ms: number }[] = [];

function record(result: ReturnType<typeof runStep>): void {
  const mark = result.failures.length === 0 ? 'ok  ' : 'FAIL';
  errLine(`  ${mark} step ${result.step.n}: ${result.step.title} (${result.ms} ms)`);
  for (const failure of result.failures) {
    errLine(`       assertion failed — ${failure}`);
  }
  results.push({
    step: result.step.n,
    title: result.step.title,
    failures: result.failures,
    ms: result.ms,
  });
}

// The demo is a prerequisite for steps 2–6 even when it is not itself selected.
const needsCorpus = [2, 3, 4, 5, 6].some((n) => wanted(n));
if (wanted(1) || needsCorpus) {
  const outcome = runStep(stepOne);
  if (wanted(1)) record(outcome);
  else errLine(`  ..   step 1 run as a prerequisite (${outcome.ms} ms)`);
  if (outcome.failures.length > 0 && !wanted(1)) {
    errLine('smoke FAILED: step 1 is a prerequisite and did not pass');
    process.exit(1);
  }
}

const all = readAllResults(config);
const taxDoc = all.find(
  (r) => r.doctype === 'grundsteuer_messbetrag' && r.deadline_status === 'resolved',
);
const heldDoc = all.find((r) => r.gate_decision === 'needs_review');
const persisted = taxDoc ?? all[0];

const steps: SmokeStep[] = [
  {
    n: 2,
    title: 'pnpm eval --split=dev — the per-field metrics table',
    say: 'precision and recall per field, and n',
    command: ['pnpm', '--silent', 'eval', '--split=dev'],
    assertions: [
      exits(0),
      firstStdoutLineContains('synthetic'),
      stdoutContains('| field'),
      stdoutContains('precision'),
      stdoutContains('recall'),
      stdoutContains('issuing_authority'),
      stdoutContains('aktenzeichen'),
      stdoutContains('bescheid_date'),
      stdoutContains('deadline_end'),
    ],
  },
  {
    n: 3,
    title: 'pnpm eval --sweep — the threshold trade-off table',
    say: 'how much automation do you buy, and what does it cost you in missed Fristen',
    command: ['pnpm', '--silent', 'eval', '--sweep'],
    assertions: [
      exits(0),
      firstStdoutLineContains('synthetic'),
      pipeLineCount(7),
      stdoutContains('coverage'),
      stdoutContains('wrong deadlines passed'),
    ],
  },
  {
    n: 4,
    title: 'pnpm explain <doc-id> — the deadline derivation as a numbered trace',
    say: 'Bescheiddatum, service fiction, weekend/holiday shift, one-month period, provision at each step',
    command: ['pnpm', '--silent', 'explain', taxDoc?.doc_id ?? 'missing'],
    assertions: [
      exits(0),
      stdoutContains('§ 355'),
      stdoutContains('§ 122 Abs. 2 Nr. 1 AO'),
      stdoutContains('§ 108 Abs. 3 AO'),
      lineCountAtLeast(8),
      stdoutMatches(/^ {2}1\. \[/m, 'numbers its derivation steps'),
      stdoutContains('ordinary_post'),
    ],
  },
  {
    n: 5,
    title: 'pnpm explain <held-doc-id> — a document below threshold',
    say: 'the gate reason names which of the three signals failed, not a blended score',
    command: ['pnpm', '--silent', 'explain', heldDoc?.doc_id ?? 'missing'],
    assertions: [
      exits(0),
      stdoutMatches(/needs_review/, 'names the gate decision'),
      stdoutMatches(/lowest signals? (ocr|schema|rules)/, 'names the failing signal'),
      stdoutContains('← lowest'),
      stdoutContains('FAIL '),
      stdoutContains('minimum'),
    ],
  },
  {
    n: 6,
    title: 'the result is persisted, with the run record naming model, prompt version and threshold',
    say: 'show it on disk',
    produce: () => {
      // Demo step 6 is "show the persisted result". Reading the file is a truer
      // form of that assertion than shelling out to `cat`, and the only form
      // that behaves identically on every platform.
      const path = resultPath(config, persisted?.doc_id ?? 'missing');
      if (!existsSync(path)) return asOutput(`no result file at ${path}`, 1);
      return asOutput(readFileSync(path, 'utf8'));
    },
    assertions: [
      exits(0),
      stdoutContains('"prompt_version"'),
      stdoutContains('"model"'),
      stdoutContains('"gate_threshold"'),
      stdoutContains('"llm_mode"'),
      stdoutContains('"document_confidence"'),
      stdoutContains('"steps"'),
    ],
  },
  {
    n: 7,
    title: 'pnpm test — the suite green, with the deadline engine cases visible',
    say: 'the deadline engine has its own cases',
    command: ['pnpm', 'test'],
    assertions: [exits(0), outputContains('deadline-ao'), outputContains('Test Files')],
  },
];

if (taxDoc === undefined && (wanted(4) || wanted(6))) {
  errLine('smoke FAILED: no resolved tax document to explain — the corpus produced none');
  process.exit(1);
}
if (heldDoc === undefined && wanted(5)) {
  errLine('smoke FAILED: no held document to explain — the gate held nothing');
  process.exit(1);
}

for (const step of steps) {
  if (!wanted(step.n)) continue;
  record(runStep(step));
}

const failed = results.filter((result) => result.failures.length > 0);

errLine('');
if (failed.length === 0) {
  outLine(`smoke: ${results.length} demo steps walked, all assertions passed`);
  process.exit(0);
}

errLine(`smoke FAILED at ${failed.length} of ${results.length} steps:`);
for (const result of failed) {
  errLine(`  step ${result.step} (${result.title})`);
  for (const failure of result.failures) errLine(`    - ${failure}`);
}
process.exit(1);
