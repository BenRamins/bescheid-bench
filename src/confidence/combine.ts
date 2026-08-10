import { SIGNAL_NAMES, signalValue, type Signals } from './signals.ts';

/**
 * **The single assignment site for `document_confidence`.**
 *
 * F7 spec rule 4: the three signals combine by **minimum, not by mean**, so one
 * bad signal cannot be averaged away. A document read perfectly, extracted
 * perfectly, and carrying a malformed Aktenzeichen is not a two-thirds-good
 * document — it is a document with a malformed Aktenzeichen, and the number has
 * to say that.
 *
 * F7.S2.T2 enforces this mechanically:
 *
 *     grep -rn "document_confidence *=" src/ | grep -v "src/confidence/combine.ts" | wc -l
 *
 * must print `0`. If you find yourself wanting to assign it somewhere else, the
 * thing you actually want is a fourth signal.
 *
 * **An unavailable signal is skipped, not scored** — R9a.T3. A vision model
 * reports no per-word confidence, so `signals.ocr` is `null` on that arm. The
 * minimum is taken over the signals that exist, and the document is held anyway:
 * `src/gate/gate.ts` refuses to auto-approve anything carrying an unmeasured
 * signal, with a reason naming it. The alternative — folding the absence in as a
 * 0 — would produce a confidence of 0.00 on a document nobody found fault with,
 * and a reader would reasonably conclude the scan was unreadable when in truth
 * it was never scored.
 */
export function combineSignals(signals: Signals): number {
  const measured = SIGNAL_NAMES.map((name) => signalValue(signals, name)).filter(
    (value): value is number => value !== null,
  );
  const document_confidence = measured.length === 0 ? 0 : Math.min(...measured);
  return document_confidence;
}

/** Why the minimum, phrased for a reader who expected an average. */
export const COMBINATION_RULE =
  'document_confidence is the minimum of {ocr, schema, rules}, never their mean: ' +
  'one bad signal must not be averaged away by two good ones. A signal the engine ' +
  'does not report is unavailable rather than zero, and holds the document outright.';
