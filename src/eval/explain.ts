import type { ExtractedField } from '../contracts/fields.ts';
import type { PipelineResult } from '../contracts/result.ts';
import { COMBINATION_RULE } from '../confidence/combine.ts';
import { lowestSignals, signalValue, SIGNAL_NAMES, SUB_SIGNAL_NAMES } from '../confidence/signals.ts';
import { oneLine } from '../meta/cli.ts';
import { resolveOutputEncoding, toAscii } from '../meta/output-encoding.ts';

/** Target width for the fields and checks blocks — A3. `gate_reason` is exempt; see below. */
const LINE_WIDTH = 80;

/**
 * `name = "value" confidence 0.93 chars 412..456`, position-independent —
 * A3. The previous `padEnd(18)`/`padEnd(46)` pair produced misaligned columns
 * the moment a value exceeded 46 characters (a real authority name like
 * `Stadt Wuppertal - Ressort Steuern und Abgaben` is 44 before quoting), and
 * an unlabelled value column besides. The value is truncated only as far as
 * this document's actual field name and span text require, so a typical short
 * value prints in full and only a genuinely long one loses its tail.
 *
 * On an ASCII-encoding run, truncation is measured against the rendered
 * length instead — AMT-61 / BL-A1: `Finanzamt München` grows by one character
 * per umlaut once `guard()` transliterates it for a non-TTY Windows capture,
 * so sizing against the raw `field.value.length` alone would let the
 * 80-column promise slip after the fact. A UTF-8 run measures and slices the
 * raw value exactly as before this fix — deliberately not unconditional:
 * rendering ahead of time regardless of mode would ASCII-mangle a merely-long
 * value (one needing its tail cut for width, nothing to do with encoding) even
 * on a UTF-8 run, which is precisely the regression a real console session
 * surfaced (a long `gate_reason` losing its umlauts on the pinned-`utf8`
 * `pnpm queue` child). A value short enough to fit either way still prints
 * its real UTF-8; only one that needs truncating *and* is on an ASCII run
 * falls back to the pre-rendered form, which `guard()`'s own transliteration
 * then leaves untouched (idempotent).
 */
function fieldLine(name: string, field: ExtractedField): string {
  const span =
    field.source_span === null
      ? 'not located on the page'
      : `chars ${field.source_span.start}..${field.source_span.end}`;
  const prefix = `  ${name} = `;
  const suffix = ` confidence ${field.confidence.toFixed(2)} ${span}`;
  const quoteOverhead = 2;
  const budget = Math.max(3, LINE_WIDTH - prefix.length - suffix.length - quoteOverhead);
  const rendered = resolveOutputEncoding() === 'ascii' ? toAscii(field.value) : field.value;
  const value =
    rendered.length > budget ? `${rendered.slice(0, Math.max(0, budget - 3))}...` : field.value;
  return `${prefix}${JSON.stringify(value)}${suffix}`;
}

/**
 * `pnpm explain <doc-id>` — F8 spec rule 6.
 *
 * One document's derivation, printed as a trace: the numbered statutory steps
 * with their provisions, then the three signals, then the gate decision. The
 * point is that the deadline logic is inspectable **without reading source**. A
 * caseworker who disagrees with a date should be able to point at the step they
 * disagree with.
 *
 * `needs_review` appears on exactly one line, so the decision is greppable.
 */

export function explainLines(result: PipelineResult): string[] {
  const lines: string[] = [];

  lines.push(`${result.doc_id}  ${result.doctype}  tier=${result.tier} split=${result.split}`);
  lines.push(`classification: ${result.doctype_reason}`);
  lines.push(
    `provenance: ocr=${result.provenance.ocr_adapter} (${result.provenance.ocr_source}) ` +
      `llm=${result.provenance.llm_adapter} mode=${result.provenance.llm_mode} ` +
      `prompt=${result.provenance.prompt_version}` +
      (result.provenance.repaired ? ' (repaired)' : ''),
  );

  lines.push('');
  lines.push('fields');
  if (result.fields === null) {
    lines.push('  none — nothing was extracted from this document');
  } else {
    for (const [name, field] of Object.entries(result.fields)) {
      lines.push(fieldLine(name, field));
    }
  }

  lines.push('');
  lines.push(`deadline derivation — ${result.rule_applied}`);
  lines.push(`  service assumption: ${result.service_assumption}` +
    (result.bundesland === null ? '' : `, Bundesland ${result.bundesland}`));
  if (result.steps.length === 0) {
    lines.push('  no steps — the derivation never started');
  } else {
    for (const step of result.steps) {
      lines.push(`  ${step.n}. [${step.provision}] ${step.rule}`);
      lines.push(`       → ${step.output}`);
    }
  }
  lines.push(
    result.deadline_status === 'resolved'
      ? `  deadline_end: ${result.deadline_end}`
      : `  deadline_end: unresolved — ${result.unresolved_reason ?? 'no reason recorded'}`,
  );

  lines.push('');
  lines.push('checks');
  if (result.checks.length === 0) lines.push('  none were run');
  for (const check of result.checks) {
    // 32 fixed columns (indent + PASS/FAIL + padded name) + this limit stays
    // inside 80; `oneLine`'s own default of 132 would not (32 + 132 = 164).
    lines.push(
      `  ${check.passed ? 'PASS' : 'FAIL'} ${check.name.padEnd(24)} ${oneLine(check.reason, 46)}`,
    );
  }

  const lowest = lowestSignals(result.signals);
  lines.push('');
  lines.push('signals');
  for (const name of SIGNAL_NAMES) {
    const value = signalValue(result.signals, name);
    // An unreported signal is named as such. Printing 0.00 would send a reader
    // hunting for a bad scan that was never scored — R9a.T3.
    const shown = value === null ? 'unavailable' : value.toFixed(2);
    const marker = value !== null && lowest.names.includes(name) ? '  ← lowest' : '';
    lines.push(`  ${name.padEnd(8)} ${shown}${marker}`);
  }
  lines.push(`  combined ${result.document_confidence.toFixed(2)} — ${COMBINATION_RULE}`);

  // R4.T1: the rules signal, decomposed. A reader who sees `rules 0.30` gets to
  // find out which of five different questions produced it — and, in the case
  // this story exists for, that the answer was "the sender is not in our lookup
  // table" rather than anything about the document.
  lines.push('');
  lines.push('rules sub-signals');
  for (const group of SUB_SIGNAL_NAMES) {
    const sub = result.signals.rules[group];
    if (sub.checks.length === 0) continue;
    const shown = sub.value === null ? 'not scored' : sub.value.toFixed(2);
    const failing = sub.failing.length === 0 ? '' : `  failing: ${sub.failing.join(', ')}`;
    lines.push(`  ${group.padEnd(13)} ${shown}${failing}`);
  }

  lines.push('');
  lines.push(`gate: ${result.gate_decision} at threshold ${result.gate_threshold.toFixed(2)}`);
  lines.push(`  ${result.gate_reason}`);

  return lines;
}
