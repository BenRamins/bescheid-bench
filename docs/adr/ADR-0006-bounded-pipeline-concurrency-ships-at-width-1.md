# ADR-0006: Bounded pipeline concurrency ships at width 1, ahead of its own trigger

- **Status:** accepted
- **Date:** 2026-08-02
- **Scope:** repo:bescheid-bench

## Context

The hardening-pass performance review's finding P5: every document loop in
this repo is `for (… of …) { await … }`, and the tesseract OCR worker is a
single module-scope instance that cannot serve two concurrent `recognize()`
calls. Correct at 66 documents — determinism beats wall-clock — but measured
at **1.07–1.18 s per scanned document**, so a run-2 corpus of 10,000 scanned
documents is ≈3.3 hours single-threaded, ≈50 minutes at 4-wide.

The backlog's own row for P5 sets the trigger: act "when the corpus exceeds
roughly 1,000 documents, or a full `pnpm demo` stops fitting in a coffee
break." That trigger has **not** fired — today's corpus is 51 documents. This
change does not itself widen anything observable: it builds the mechanism and
ships it at `PIPELINE_CONCURRENCY=1`, the default. The alternative — waiting
for the trigger — turns "the corpus grew" into an emergency refactor of a
single-worker tesseract adapter and a hand-written breaker, done under the
time pressure of an actual run-2 corpus already sitting on disk. Building it
now, ahead of that pressure, costs nothing today and is verified to cost
nothing (see the Verification section of the AMT-65 plan this ADR accompanies:
`pnpm demo:mini`'s output tree is byte-identical before and after this change).

AMT-117 (buffered stage logging, so a widened pipeline's progress output does
not need its own separate fix) landed first and is the co-scheduled dependency
this change assumes.

Two properties of today's shipped behaviour are deliberately **not** preserved
above width 1: stage-log line ordering between documents, and the exact
meaning of the failure breaker. Both are decided below rather than left
implicit.

## Decision

**Build `src/meta/concurrency.ts` (`mapWithConcurrency` /
`mapWithConcurrencyUntil`) as a general-purpose bounded-width helper, thread a
new `PIPELINE_CONCURRENCY` preflight key through `src/extract/batch.ts`'s
`processMany`, `src/corpus/fetch.ts`'s `fetchCorpus`, and a `createScheduler`
pool in `src/ocr/local.ts`, and ship it defaulting to width 1.**

At `width <= 1` both helper functions run a plain sequential `for` loop rather
than a pool of one — not a generic width-N pool that happens to collapse
correctly, but literally the same loop shape the hand-written code used before
this module existed. That is what makes "byte-identical at width 1" a
provable property of the code rather than an inference from testing.

Three consequences of widening above 1 are named explicitly:

**1. Stage-log line ordering between documents is no longer meaningful.**
`RunLogger.log()` (`src/meta/log.ts:24-32,69`) writes one `StageEvent` per
`stream.write(JSON.stringify(line) + '\n')` call — a single write is atomic,
so two documents' lines never interleave *mid-line* — but which document's
line lands first in the file is now a race between whichever documents happen
to reach that stage first, not manifest order. Every line still carries
`doc_id` and `stage`, so the file stays fully attributable: sorting by
`(doc_id, stage)` recovers a canonical, order-independent view, and no line is
ever partial, truncated, or corrupted. A reader who wants "what happened to
document X, in order" is unaffected — that document's own lines are still
written by whichever single worker processed it, in the order its pipeline
stages actually ran.

**2. The breaker is redefined: "consecutive in manifest order" becomes
"failures since the last success, in completion order."**
The old rule (`src/extract/batch.ts` before this change) incremented a
`consecutive` counter on a failing document, reset it on any document that
reached the model, and checked it once per document *in manifest order* — a
definition that only parses when dispatch order and completion order are the
same thing, i.e. at width 1. Above width 1 several documents are in flight at
once, so "consecutive in manifest order" has no single order left to be
consecutive *in*. The generalisation counts failures since the last success as
completions actually arrive, mutated in the synchronous span immediately after
each `processDocument` call resolves — never straddling an `await`, so it
cannot race even with several documents in flight (Node's single-threaded
event loop means no two such spans ever interleave).

*Width-1 equivalence, asserted rather than argued:* at width 1, dispatch order
and completion order are identical, and a success still resets the counter to
zero exactly as before. The new rule therefore computes byte-identical trip
decisions to the old one for every already-shipped run — pinned directly by
`batch.test.ts`'s three original breaker tests, which pass unchanged.

On trip: stop dispatching, drain whatever is already in flight (those
documents finish rather than being aborted mid-way), and mark every
undispatched row `skipped` in manifest order. This falls out of
`mapWithConcurrencyUntil`'s design rather than needing separate bookkeeping:
its dispatch cursor only ever advances, so the set of never-dispatched indices
is always a contiguous suffix of the input.

The trade-off this creates is named, not hidden: above width 1, `attempted`
can now exceed the configured `breakerLimit` by up to `width - 1`, because
workers already mid-document when the trip is observed finish that document
rather than abandon it. `BatchReport` carries both `attempted` and
`breakerLimit` so this is always visible in the run's own numbers, and
`batch.test.ts`'s width-4 case asserts the bound rather than an exact count.

**3. Plain total observed failures was rejected as the trigger.** Counting
every failure ever seen, rather than failures since the last success, would
trip on a pattern like `fail, ok, fail, ok, fail` — which today's shipped rule
tolerates (the run finishes) — silently changing width-1 behaviour and
breaking the byte-identical guarantee this whole change exists to preserve.
"Since the last success" is the one rule that is *identical* to today's at
width 1 while still generalising to fan-out.

## Consequences

- **Positive.** The run-2 corpus becomes a one-line `.env` change
  (`PIPELINE_CONCURRENCY=N`) instead of a refactor discovered under time
  pressure, with `src/ocr/local.ts`'s single-worker tesseract path already
  widened via `createScheduler` and ready to take it.
- **Positive.** `mapWithConcurrency` / `mapWithConcurrencyUntil` are
  colocated, independently tested, and carry no OCR- or batch-specific
  knowledge, so `src/corpus/fetch.ts`'s serial `for` loop widens for free
  through the same helper and the same config key.
- **Positive.** Width-1 output is provably unchanged, not merely tested as
  unchanged: both helpers collapse to a hand-written `for` loop below width 2,
  so there is no generic pool code path in play at the only width this run
  ships.
- **Negative / trade-off.** Stage-log line ordering between documents is no
  longer meaningful above width 1 (Decision 1). Mitigated, not eliminated: the
  file stays fully attributable by `(doc_id, stage)`, and per-document
  ordering is untouched.
- **Negative / trade-off.** `attempted` can overshoot `breakerLimit` by up to
  `width - 1` documents (Decision 2). Bounded and always visible on
  `BatchReport`, never silent.
- **Negative / trade-off.** `src/corpus/fetch.ts` and `src/extract/batch.ts`
  share one concurrency knob even though `perf.md` recommends a lower width
  for network fetches than for CPU-bound OCR/LLM calls. Every `source_url` in
  the tracked manifest is a local `file:` today, so this is inert; splitting
  the knob is filed as a follow-up rather than added speculatively.
- **Rejected — wait for the backlog's trigger before building anything.** That is
  what turns "the corpus grew past 1,000 documents" into an emergency
  refactor at exactly the moment there is least slack to get the breaker and
  the OCR pool right. Building now, at width 1, is verified to cost nothing
  observable today.
- **Rejected — widen `src/synth/generate.ts` / `src/synth/degrade.ts` in this
  same change.** Corpus generation is a one-shot dev-time cost, not a
  per-run cost, and its PRNG streams (`src/synth/content.ts:113-118`) need
  their own audit before fan-out could be trusted not to change which
  documents get generated. Filed as a follow-up, not done here.
- **Rejected — a second, separate concurrency knob for network vs. CPU width,
  now.** `perf.md` itself suggests this eventually, but nothing in the
  tracked corpus exercises the network path yet — a config key with no
  observed need is exactly the premature abstraction this repo's conventions
  argue against. One knob, reused, until a second one is needed for real.
- **Rejected — plain total observed failures as the breaker's trigger.**
  Covered in Decision 3: it would silently change width-1 behaviour, which
  this change's entire premise forbids.
