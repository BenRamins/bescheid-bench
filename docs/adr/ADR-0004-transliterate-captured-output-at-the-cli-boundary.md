# ADR-0004: ASCII transliteration lives at the CLI write boundary, never in source data

- **Status:** accepted
- **Date:** 2026-08-02
- **Scope:** repo:bescheid-bench

## Context

On Windows, capturing or piping any CLI command's output — a pipe, `| clip`, a
captured log file, a CI run — mangles every non-ASCII byte at the active code
page: `§`→`┬º`, `ü`→`├╝`, `→`→`Γåÿ`, verified at code page 437 (backlog item
A1). Interactive use is unaffected: a console window writes through
`WriteConsoleW`, which bypasses the code page entirely, so the failure is
specific to captured output, not to the CLI generally.

The non-ASCII characters involved are not decoration, they are data. `§`
appears in `PROVISIONS`/`BRANCHES` (`src/rules/deadline.ts`), `→` is baked
into `steps[].output`, and umlauts appear in every generated authority name
and in Land evidence. The same strings reach the operator console's
`GET /api/document/:docId` verbatim, over HTTP, as real UTF-8 — byte-verified
by `src/console/document-view.test.ts`. A source-level sweep (replacing `§`
with `Par.` etc. directly in `src/rules/`, `src/synth/`, `prompts/`) would fix
the CLI by corrupting the browser and the underlying data both, since there is
exactly one copy of each string and both surfaces read it.

`console.log` appears zero times in `src/` or `scripts/`. Every one of the 65
`outLine` and 79 `errLine` call sites funnels through one physical write —
`guard()` in `src/meta/cli.ts` — a single choke point, not a many-file sweep.
The 2026-08-01 hardening pass priced this as a "~280-character sweep of
decorative `—`/`→`/`←`/`…`/`·` across many files" and deferred it
(backlog item A1); that pricing assumed the source-sweep shape of fix, which
this ADR does not take.

## Decision

Transliteration happens at exactly one place: `guard()` in `src/meta/cli.ts`,
immediately before `stream.write`, gated on `activeEncoding()`
(`src/meta/output-encoding.ts`) — `win32 && !isTTY` by default, overridable
both ways by `--ascii`/`--utf8` or `OUTPUT_ENCODING`. Nothing upstream of that
point — `src/rules/`, `src/synth/`, `prompts/`, the in-memory
`PipelineResult`, the HTTP responses the console serves — is ever touched.
The browser is untouched *by construction*: HTTP responses never pass through
`guard()`.

Two call sites are rendering-aware ahead of the boundary, for column budgets
rather than correctness: `oneLine()` (`src/meta/cli.ts`) and `fieldLine()`
(`src/eval/explain.ts`) both switch, on `resolveOutputEncoding()`, to
measuring their truncation limit against `toAscii(value).length` rather than
the raw length — because `§` growing to `Par.` *after* a budget was already
measured is exactly how the 80-column layout (A3/AMT-121) would silently
break once `guard()` transliterates. On an ASCII run only a value long enough
to need truncating falls back to the pre-rendered form (idempotent under
`guard()`'s later pass); on a UTF-8 run the two functions behave exactly as
they did before this change, byte for byte, truncation included. That
conditional split is deliberate, not incidental — see *Consequences* for the
regression that made it non-optional.

**Tension with AMT-123/HP-A7, and why it is not a contradiction.** That change
moved orthography the *opposite* direction: `prompts/classify.v2.md` and
`prompts/extract.v2.md` had Swiss `ss` spellings corrected back to `ß`.
Prompts are model input — they must be correct German, because the model
reads them character for character and correctness there is the whole point.
Captured stdout is a fallback rendering for a terminal that structurally
cannot carry the original bytes; it is not input to anything downstream of
itself. Same character, opposite direction, because the two surfaces are not
the same kind of surface: one is data the pipeline produces and consumes, and
must stay correct; the other is a rendering compromise for a display that
cannot show the truth, applied only at the moment of display.

## Consequences

- **Positive:** `pnpm explain <doc> | clip` on Windows now produces readable
  ASCII; `--utf8` / `OUTPUT_ENCODING=utf8` recovers the exact bytes one flag
  away; the browser trace and the on-disk data are byte-identical to before
  this change, because nothing upstream of `guard()` moved.
- **Positive:** the fix is roughly 170 lines of production code across six
  files (one new module, `src/meta/cli.ts`, `src/eval/explain.ts`,
  `src/console/runner.ts`, `src/meta/smoke.ts`, `vitest.config.ts`) — not the
  many-file sweep the hardening pass priced and deferred. The one-choke-point
  architecture this repo already had (`guard()`) is what made that possible.
- **Negative / trade-offs:** PowerShell 5.1's `>` redirect writes
  UTF-16LE-with-BOM regardless of what the process sends it — the shell's own
  redirect encoding, unreachable from inside Node. This ADR, and the code it
  describes, fixes the *pipe/capture* half only; the redirect half is
  documented in `README.md` § Windows output, not fixed. The backlog's A1 row
  says so plainly rather than claiming a full fix.
- **Negative / trade-offs:** on an ASCII-encoding run, `oneLine()` and
  `fieldLine()` fall back to the pre-rendered ASCII form for a value that
  needs truncating, which means a document whose *overlong* field value or
  reason also carries an umlaut shows `Muenchen` instead of `München` in that
  one truncated spot even where the rest of the line would otherwise stay
  UTF-8-shaped. Judged acceptable, and only reachable on an actual ASCII run:
  narrower than the bug being fixed (one edge case inside truncation, not
  every umlaut on the page), and computing an exact UTF-8-safe slice boundary
  from a rendered length would need a character-by-character search rather
  than the constant-time slice this fix uses.
- **Rejected — sweep the non-ASCII literals out of `src/rules/`, `src/synth/`
  and `prompts/`.** What the hardening pass priced and deferred. Wrong as a
  shape, not only expensive: the data is load-bearing (statute citations,
  real orthography) and shared verbatim with the browser and the LLM prompts,
  so editing it to fix a Windows terminal would corrupt every other consumer
  of the same string.
- **Rejected — transliterate unconditionally, regardless of platform or
  TTY.** Would make `pnpm explain` show `Par. 355` even in a UTF-8-capable
  interactive terminal, and would make the operator console's streamed run
  log (`src/console/runner.ts`'s spawned child) render ASCII in a browser
  that handles UTF-8 perfectly well — a regression on the exact surface
  backlog item A1 calls "the supported way to read a trace on Windows" today.
  Auto-detection plus an explicit override in both directions is what keeps
  the paths that already work working.
- **Rejected — have `oneLine()`/`fieldLine()` render ahead of the boundary
  unconditionally too** (measure and slice via `toAscii` regardless of
  `resolveOutputEncoding()`, on the theory that a merely-*long* value needs
  the same conservative handling either way). Tried first, and caught by the
  browser no-regression check this ADR's own verification calls for, not by
  the suite: with the console's `pnpm queue` child correctly pinned to
  `OUTPUT_ENCODING=utf8`, a real held document's gate reason quoting
  `"Stadt Münst"` (a degraded-tier authority name, itself truncated by the
  corpus generator) still came back as `"Stadt Muenst"` in the streamed log,
  because the reason text was long
  enough to need truncating regardless of encoding and the unconditional
  version could not tell "needs truncating" apart from "needs ASCII." The two
  concerns are independent — a string can be long without needing ASCII, or
  short and needing it — and conflating them is what produced the regression.
  `src/eval/explain.test.ts` and `src/gate/queue.test.ts` both gained a
  UTF-8-run case pinned to this exact failure so it cannot come back silently.
