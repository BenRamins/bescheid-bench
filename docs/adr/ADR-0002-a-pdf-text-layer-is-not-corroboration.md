# ADR-0002: A PDF text layer is not corroboration

- **Status:** accepted
- **Date:** 2026-08-01
- **Scope:** repo:bescheid-bench

## Context

`values_supported_by_page` checks that each extracted field is literally present
in the page text, and scored it `soft` — a passing check that contributes to the
rules signal. The reasoning was that a value the model invented would not appear
on the page, so finding it there is evidence the extraction is faithful.

That reasoning holds only when the page text came from **pixels**. The harness
has two OCR paths (`src/ocr/local.ts`): a `pdfjs` text-layer read, which is fast
and used whenever the PDF carries one, and a tesseract render, used when it does
not. A PDF's text layer is written by whoever made the PDF, and `getTextContent`
never consults `textRenderingMode` — text drawn invisibly (`3 Tr`), white on
white, at zero alpha, or positioned outside the CropBox comes back identical to
text a human can read. Verified against the installed `pdfjs-dist@6.2.108`
worker source during the hardening pass.

So on the text-layer path the check asks the document to vouch for itself. The
concrete attack: a notice renders one authority and date visibly, and carries a
second, self-consistent pair in invisible text. An injected instruction steers
extraction to the invisible values; `findSpan` locates them, because they really
are in the text layer; `values_supported_by_page` passes; the deadline engine
derives a wrong statutory date from wrong inputs; the document auto-approves. A
caseworker opening the PDF sees only the visible values and cannot reproduce the
discrepancy. That is *a wrong deadline that passes the gate* — the failure mode
this artefact exists to prevent.

Unreachable on run 1's corpus, every document of which this repo generated. It
becomes reachable at the first real PDF.

## Decision

`values_supported_by_page` is `soft` only when `ocrSource === 'tesseract'`.
On `text_layer` (and on `none`) it is **`informational`**, and its reason says
why. `informational` checks are filtered out of the rules ratio entirely
(`src/confidence/signals.ts`), so the check still *reports* what it found and
stops *pricing* it.

`CheckInput.ocrSource` is **required**, not optional with a default. A default
would be a security decision made by forgetting; a required field makes the
compiler ask every caller which path produced its text.

## Consequences

- **Positive:** the confidence score stops claiming corroboration it has not
  earned. The check still appears in `pnpm explain` with its finding intact, so
  nothing is hidden from a reader — only its weight changes. The required field
  means a future call site cannot silently inherit the permissive reading.
- **Positive:** cost measured, not assumed. A hardening-pass repricing probe
  re-prices all 51 stored results: **zero** documents move, for two independent
  reasons — all 24 text-layer documents have no soft failures, so removing a
  *passing* check from both sides of the ratio leaves it at 1.000; and `rules` is
  not the minimum for any of them, so `Math.min` would not propagate a change
  anyway. The honesty fix is free on this corpus.
- **Negative:** it will not be free on a real one. A text-layer document that
  *also* carries a soft failure now scores lower than it did, and that is the
  intended direction. Expect the sweep's coverage column to fall somewhat when
  the real corpus lands; that is the check no longer paying for itself.
- **Negative:** this is a compensating control, not a fix. It stops the harness
  *crediting* invisible text; it does not *detect* it. A hostile document can
  still steer extraction — it just cannot buy confidence with the result.
- **Rejected — full dual-path detection.** Run both OCR paths on a non-synthetic
  corpus and hard-fail when a value is in the text layer but absent from the
  render. That genuinely detects the attack and is the right eventual answer, but
  it roughly doubles per-document OCR cost and there is no corpus to validate it
  against yet. **Act on it when:** the first non-synthetic row lands in
  `manifest.json`. Recorded in the backlog.
- **Rejected — leaving it `soft` and documenting the caveat.** The caveat would
  live in prose while the number kept asserting the opposite. This project's
  product is honest numbers; a footnote is not a substitute for the figure being
  right.
