import { readAllResults } from '../extract/results.ts';
import { corpusBlocks } from '../eval/all-corpora.ts';
import { sweep } from '../eval/sweep.ts';
import { readLabels } from '../golden/labels.ts';
import { buildQueue } from '../gate/queue.ts';
import { dominantSubCheck, SUB_SIGNAL_NAMES } from '../confidence/signals.ts';
import { corpusPaths, resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import type { DeadlineStepRecord } from '../contracts/result.ts';

/**
 * `GET /api/evidence` — R7.
 *
 * `src/console/` was built before the plan sanctioned it: run-1 decision 10
 * deferred the HTML report to run 2, and roughly fifty commits of operator
 * console landed anyway. R7 does not delete that work — locked decision 3 —
 * it gives it the job the plan can justify, which is **the deferred M6.S3
 * report**.
 *
 * Four things, and only four, because these are the four a sceptical reader
 * needs and nothing else earns a place beside them:
 *
 * 1. every corpus, separately, each naming the origin of its ground truth
 * 2. the threshold sweep
 * 3. one deadline derivation, step by step, with the provision behind each step
 * 4. one held document, showing **which named sub-check** held it — R4.T2
 *
 * Everything here is read from **committed run records**. Nothing on this route
 * runs a pipeline, calls a model, or touches a backend: a report that recomputes
 * its own subject is not a report, and a console that can quietly produce a
 * different number from the CLI is the thing this project exists to not be.
 */

export interface DerivationTrace {
  readonly docId: string;
  readonly doctype: string;
  readonly bescheidDate: string | null;
  readonly bundesland: string | null;
  readonly deadlineEnd: string | null;
  readonly ruleApplied: string;
  readonly steps: readonly DeadlineStepRecord[];
}

export interface HeldDocument {
  readonly docId: string;
  readonly confidence: number;
  /** `registry:authority_known` — the named sub-check that dominated the hold. */
  readonly subCheck: string;
  readonly reason: string;
  /** Every rules sub-signal that ran, with its score and its failures. */
  readonly subSignals: readonly {
    readonly name: string;
    readonly value: number | null;
    readonly failing: readonly string[];
  }[];
}

export interface EvidenceBody {
  /** One block per corpus, real corpora first. Never a blended figure. */
  readonly corpora: readonly { readonly name: string; readonly lines: readonly string[] }[];
  readonly sweep: readonly {
    readonly threshold: number;
    readonly coverage: number;
    readonly precision: number | null;
    readonly wrongDeadlines: number;
  }[];
  /** `null` when no document in the corpus has a resolved deadline to trace. */
  readonly derivation: DerivationTrace | null;
  /** `null` when nothing is held — which would itself be worth seeing. */
  readonly held: HeldDocument | null;
  readonly sourcedFrom: string;
}

/**
 * The document whose derivation is worth showing.
 *
 * The *longest* trace rather than the first: a two-step derivation demonstrates
 * nothing, and the point of this panel is that the deadline is derived by rule
 * with each step naming its provision, not extracted from the page.
 */
export function buildEvidence(config: ResolvedConfig = resolveConfig()): EvidenceBody {
  const results = readAllResults(config);
  const labels = readLabels(corpusPaths('synthetic').labels);

  const resolved = results
    .filter((result) => result.deadline_status === 'resolved' && result.steps.length > 0)
    .sort((a, b) => b.steps.length - a.steps.length || a.doc_id.localeCompare(b.doc_id));
  const trace = resolved[0];

  const queue = buildQueue(results);
  const worst = queue[0];
  const worstResult = worst === undefined ? undefined : results.find((r) => r.doc_id === worst.docId);

  return {
    corpora: corpusBlocks(config, 'dev').map((block) => ({ name: block.name, lines: block.lines })),
    sweep: sweep({ labels, results, split: 'dev' }).map((row) => ({
      threshold: row.threshold,
      coverage: row.coverage,
      precision: row.precision,
      wrongDeadlines: row.wrongDeadlines,
    })),
    derivation:
      trace === undefined
        ? null
        : {
            docId: trace.doc_id,
            doctype: trace.doctype,
            bescheidDate: trace.fields?.bescheid_date.value ?? null,
            bundesland: trace.bundesland,
            deadlineEnd: trace.deadline_end,
            ruleApplied: trace.rule_applied,
            steps: trace.steps,
          },
    held:
      worst === undefined || worstResult === undefined
        ? null
        : {
            docId: worst.docId,
            confidence: worst.confidence,
            subCheck:
              dominantSubCheck(worstResult.signals.rules) === null
                ? 'no rule sub-check failed'
                : worst.subCheck,
            reason: worst.reason,
            subSignals: SUB_SIGNAL_NAMES.map((name) => ({
              name,
              value: worstResult.signals.rules[name].value,
              failing: worstResult.signals.rules[name].failing,
            })).filter((sub) => worstResult.signals.rules[sub.name].checks.length > 0),
          },
    sourcedFrom:
      'committed run records in $DATA_DIR/results and golden/ — no pipeline, model or backend ' +
      'was called to build this page',
  };
}

/** The report as plain text, for a terminal or a `<pre>`. */
export function renderEvidence(body: EvidenceBody): string[] {
  const lines: string[] = ['# The evidence, from committed run records', '', body.sourcedFrom];

  for (const block of body.corpora) lines.push('', ...block.lines);

  lines.push('', '## Threshold sweep', '', '| threshold | coverage | precision | wrong deadlines |');
  lines.push('|---|---|---|---|');
  for (const row of body.sweep) {
    lines.push(
      `| ${row.threshold.toFixed(2)} | ${row.coverage.toFixed(3)} | ` +
        `${row.precision === null ? '—' : row.precision.toFixed(3)} | ${row.wrongDeadlines} |`,
    );
  }

  if (body.derivation !== null) {
    const d = body.derivation;
    lines.push('', `## One deadline, derived — ${d.docId}`, '');
    lines.push(`${d.doctype}, Bescheiddatum ${d.bescheidDate ?? '—'}, ${d.bundesland ?? '—'}`);
    lines.push(`rule applied: ${d.ruleApplied}`, '');
    for (const step of d.steps) {
      lines.push(`  ${step.n}. ${step.rule}`, `     ${step.provision}`, `     → ${step.output}`);
    }
    lines.push('', `deadline_end: ${d.deadlineEnd ?? 'unresolved'}`);
  }

  if (body.held !== null) {
    const h = body.held;
    lines.push('', `## One held document — ${h.docId}`, '');
    lines.push(`confidence ${h.confidence.toFixed(2)}, held by **${h.subCheck}**`, '');
    for (const sub of h.subSignals) {
      const value = sub.value === null ? 'not scored' : sub.value.toFixed(2);
      const failing = sub.failing.length === 0 ? '' : `  failing: ${sub.failing.join(', ')}`;
      lines.push(`  ${sub.name.padEnd(13)} ${value}${failing}`);
    }
    lines.push('', h.reason);
  }

  return lines;
}
