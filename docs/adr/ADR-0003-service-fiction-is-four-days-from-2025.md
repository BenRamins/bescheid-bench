# ADR-0003: The Bekanntgabefiktion service fiction is four days, not three, from 2025-01-01

- **Status:** accepted
- **Date:** 2026-08-01
- **Scope:** repo:bescheid-bench

## Context

`SERVICE_FICTION_DAYS = 3` (`src/rules/deadline.ts`) was unconditional — every
derived deadline treated a notice as served three days after posting, under
§ 122 Abs. 2 Nr. 1 AO (tax branch) and § 41 Abs. 2 VwVfG (municipal branch).
The generator's independent twin (`src/synth/expected-deadline.ts`) held the
same `3` as a second, deliberately separate literal, so
`deadline-accuracy.test.ts`'s differential test could catch an arithmetic bug
in one side but not a *wrong constant* shared by both: get the day count
wrong and both sides move together, the comparison reports 100% agreement,
`wrong deadlines passed` prints 0 at every threshold, and the `deadline_end`
metric row prints precision and recall 1.000 while every published Frist is
wrong by the same offset. That is the exact failure mode
this artefact exists to prevent — tracked as
backlog item C2b, a blocker, before the first real evaluation.

Verified against the official free text at gesetze-im-internet.de (read-only
GET, nothing published), 2026-08-01:

| Provision | Current text | Source |
|---|---|---|
| § 122 Abs. 2 Nr. 1 AO | *"bei einer Übermittlung im Inland am **vierten** Tage nach der Aufgabe zur Post"* | gesetze-im-internet.de/ao_1977/__122.html |
| § 41 Abs. 2 S. 1 VwVfG | *"Ein schriftlicher Verwaltungsakt, der im Inland durch die Post übermittelt wird, gilt am **vierten** Tag nach der Aufgabe zur Post als bekannt gegeben."* | gesetze-im-internet.de/vwvfg/__41.html |
| Art. 97 § 1 Abs. 15 EGAO (transitional, AO side) | *"§ 122 Absatz 2 Nummer 1 ... der Abgabenordnung in der am 1. Januar 2025 geltenden Fassung sind auf alle Verwaltungsakte anzuwenden, die **nach dem 31. Dezember 2024** zur Post gegeben ... werden."* | gesetze-im-internet.de/aoeg_1977/art_97__1.html |

Both provisions were amended from the third day to the fourth by the
Postrechtsmodernisierungsgesetz (PostModG). The VwVfG side carries no
EGAO-style transitional article of its own; its commencement is Art. 43
Abs. 2 PostModG, in force 2025-01-01, so it governs every act posted from
that date onward regardless. That gives **one boundary date for both
branches**: posted `>= 2025-01-01`.

`src/synth/content.ts`'s `DATE_WINDOW` is `{ from: '2025-02-01', to:
'2025-11-30' }` — the entire corpus is dated after the boundary, so every
deadline the pipeline published before this change was derived under the
superseded, pre-amendment text.

**The trigger is the *Aufgabe zur Post* date, not the Bescheiddatum.** The
pipeline has no independent signal for when a notice was actually posted; it
uses `bescheid_date` (the date printed on the notice) as a proxy — a
modelling assumption that predates this change (`deriveDeadline`'s step 1
already reads `bescheid_date` as the fiction's anchor). The date branch makes
that proxy load-bearing at a real statutory boundary rather than a cosmetic
one, so it is written down here instead of staying implicit. Run 1's
synthetic corpus does not model any gap between posting and the printed
Bescheiddatum; a real document collected under `AMT-73` might carry one, and
that is out of this change's scope.

## Decision

`SERVICE_FICTION_DAYS` (a flat `3`) is replaced by
`serviceFictionDays(postedOn: IsoDate): 3 | 4` in `src/rules/deadline.ts`,
branching on `SERVICE_FICTION_REFORM_DATE = '2025-01-01'` (`>= reform` → 4,
else → 3). `deriveDeadline` calls it with `bescheid_date`; every derivation
step's rule text and the `BRANCHES[].serviceFiction` citation become
era-aware and name the amending act.

`src/synth/expected-deadline.ts` — the generator's independent twin — gets
the **same branch, independently implemented**: its own
`FICTION_DAYS_REFORM_DATE` literal, its own `fictionDays()` helper holding a
bare `4`/`3`, no import from `../rules/deadline.ts`. This duplication is
deliberate, not an oversight: importing the engine's function would hand the
engine's own answer to its examiner, and `deadline-accuracy.test.ts`'s
differential test would lose the one thing it exists to catch — a shared
wrong constant. `src/rules/service-fiction.test.ts` pins the two
implementations against each other instead: the value on both sides of the
boundary, behavioural agreement with the engine, a discriminating case
proving they would disagree if one side moved alone, and the boundary wired
end-to-end through `deriveDeadline` rather than only through the helpers.

The corpus was regenerated (`pnpm generate:corpus --count 24 --seed 1
--degraded`) so `golden/labels.jsonl` and the engine agree again — the R1/N1
write guards stayed armed throughout (every row `provenance: synthetic`,
`test_reads` unchanged at 0). Measured impact: **16 of 48** synthetic
deadlines moved. Three checked independently, matching the review that opened
this item: `syn-1-005` (Stadt Nürnberg, BY) now derives **2025-11-06**;
`syn-1-001` (Stadt Freiburg im Breisgau, BW) **2025-04-11**; `syn-1-002`
(Finanzamt Berlin-Mitte, BE) **2025-07-04**.

## Consequences

- **Positive:** the `deadline_end` row can eventually be published as
  trustworthy — this was the structural blocker backlog item C2b named before
  the first real evaluation. `AMT-73` (build and label the real corpus) and
  `AMT-128` (first real evaluation) are unblocked; `AMT-68` (PLZ→Land table
  verification) remains the other, independent blocker.
- **Positive:** the branch is visible and testable rather than a silent
  assumption. `pnpm explain` now prints "am vierten Tag" / "Vierter Tag" and
  cites the amending act, so a reader can check the derivation against the
  statute without reading source.
- **Negative / trade-offs:** every synthetic label with a pre-existing
  `expected_deadline` was subject to moving the moment the corpus
  regenerated (16 of 48 did) — expected and unavoidable, but any external
  analysis captured against the old `golden/labels.jsonl` is now stale. The
  51 recorded LLM fixtures in `src/llm/fixtures/` went stale for the same
  reason (the generated documents' printed dates changed, so their prompt
  hashes changed) and were deleted rather than left as 51 dead files;
  `FixtureAdapter` falls through to `deriveResponse` (`fixture:derived`)
  until new ones are recorded — already how extraction quality is reported
  as unmeasured on this corpus.
- **Negative / trade-offs:** `bescheid_date` remains a proxy for *Aufgabe zur
  Post*, now load-bearing at a real statutory boundary rather than a
  cosmetic assumption. A real document posted materially later than its
  Bescheiddatum, straddling 2025-01-01, would derive under the wrong era.
  Judged unlikely in practice and out of scope for this change — the same
  class of documented modelling assumption as before, not a new one, and the
  engine still refuses to guess a Bundesland or an unparseable date.
- **Rejected — leave `SERVICE_FICTION_DAYS` a flat constant and just correct
  its value to 4.** Wrong as a shape, not only as a value: real documents
  collected under `AMT-73` may predate 2025-01-01 (the historical archive is
  not bounded the way the synthetic `DATE_WINDOW` is), and a flat `4` would
  silently mis-derive them exactly the way the flat `3` mis-derived the
  current corpus. Backlog item C2b already prescribed the date-aware shape;
  this ADR implements that fix, not a different one.
- **Rejected — import `serviceFictionDays` into the generator's twin.** Would
  delete the one differential test's independence on the day-count question,
  reintroducing exactly the blind spot this ADR closes. See *Decision* above.
- **Rejected — model § 122a Abs. 4 AO (electronic Bereitstellung zum
  Datenabruf), also moved to four days by the same amendment.** The pipeline
  models ordinary post only (`service_assumption: 'ordinary_post'`);
  electronic delivery is backlog item B-12 territory and unaffected by this
  change either way.
