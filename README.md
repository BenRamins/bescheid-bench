<div align="center">

<img src="docs/assets/logo.svg" alt="bescheid-bench" width="560">

<br>

**A measurement harness for reading German administrative notices (Bescheide) with small, locally-served open models — built so the numbers can be doubted, checked, and reproduced.**

<br>

![license: Apache-2.0](docs/assets/badges/license.svg)
![TypeScript: strict](docs/assets/badges/typescript.svg)
![compute: 100% local](docs/assets/badges/local.svg)
![test split: sealed · reads: 0](docs/assets/badges/sealed.svg)
![PRs welcome](docs/assets/badges/prs.svg)

<!-- CI badge: .github/workflows/eval.yml exists but has never executed.
     After the first Actions run on this repo, add:
     [![eval](https://github.com/OWNER/bescheid-bench/actions/workflows/eval.yml/badge.svg)](https://github.com/OWNER/bescheid-bench/actions/workflows/eval.yml)
     The sealed-split badge mirrors golden/SEAL.md by hand — update it if test_reads ever moves. -->

[Quickstart](#quickstart) · [Where the numbers come from](#where-the-numbers-come-from) · [Run-to-run variance](#how-much-these-numbers-move-between-runs) · [Operator console](#the-operator-console) · [Contributing](CONTRIBUTING.md)

</div>

---

**For engineers.** `pnpm install && pnpm run doctor && pnpm demo` ends on the metrics table. The most useful thing you can do here is try to break the evaluation, not the pipeline: the test split is sealed with a read counter, every published figure is pinned to committed run records by a test that fails on drift, and the run-to-run variance of the whole apparatus is published — including one run whose headline number turned out to be an artefact of the machine. If you find a place where a number flatters itself, that is exactly the issue to open.

**Für Juristinnen und Juristen.** Die Extraktionsschemata, das Fristen-Regelwerk (§§ 122, 355 AO, Viertagesfiktion des PostModG, Feiertage der Länder) und das Bewertungsraster für die generierten Mandantenschreiben legen die Lesart eines juristischen Laien fest. Genau dort ist fachliche Kritik am wertvollsten: Prüfregel Nr. 4 gibt es nur, weil zwei Entwürfe den falschen Rechtsbehelf nannten – entdeckt beim Lesen, nicht durch die Metrik. Wo die Schemata, die abgeleiteten Fristen oder die Formulierungen einer fachlichen Prüfung nicht standhalten, ist ein Issue (gern auf Deutsch) die hilfreichste Form der Rückmeldung.

---

# Bescheid-Bench

Measurement apparatus for a German administrative-notice pipeline: it classifies
a PDF into one of three DocTypes, extracts three fields, **derives** the
statutory response deadline by rule, scores three separable confidence signals,
and gates what it cannot vouch for.

**Read every figure below with its n.** These corpora are small: one document is
3.3 points at n=30, 6.7 at n=15 and 7.7 at n=13, and `llama-server` is not
bit-reproducible across server restarts, so a borderline document extracts
differently and moves a figure by that much between runs. Read the field figures
to two significant figures at best — § How much these numbers move between runs
carries six full runs of evidence, including one whose headline figure turned out
to be an artefact of the machine rather than a finding about the pipeline.

## 1. Real scanned German documents — XFUND-DE

**The strongest evidence in this repo.** Ground truth annotated by people with no
connection to this project or to the engines being scored, over 199 real German
document scans. It is the only figure here measured against text nobody in this
repo wrote.

| engine | corpus | n | accuracy |
|---|---|---|---|
| local (tesseract) | xfund-de | 199 | 0.846 |
| vlm (german-ocr-3.1) | xfund-de | 199 | 0.690 |

Identical metric, identical n, identical pixels. **Tesseract wins by 15.6 points
at a third of the cost per page, and stays the default.** The newer, larger, more
expensive model lost the one comparison against ground truth this repo did not
write, and the two-line change to promote it was not made. That decision is the
point of the row, not the numbers in it.

XFUND is a *form*-understanding benchmark, so it scores an OCR engine and nothing
else: no Bescheiddatum, no Rechtsbehelfsbelehrung, nothing to derive a deadline
from.

## Where the numbers come from

Three corpora, measured separately and **never blended**. Each is a different
kind of evidence and the differences matter more than any single figure.

| corpus | n | ground truth written by | what it can measure |
|---|---|---|---|
| **XFUND-DE** | 199 pages | third-party annotators, published with the dataset | OCR character accuracy on real German scans |
| **OParl** | 23 documents | German municipalities' own published databases | whether the pipeline correctly *refuses* real out-of-domain documents |
| **Synthetic** | 51 documents | this repo's own generator | the harness end to end — every stage, with the deadline known by construction |

## 2. Real German municipal documents — OParl

23 council papers from 3 municipalities, with ground truth read mechanically out
of each publisher's own database alongside the PDF carrying the same values.
Nobody labelled anything.

All 23 are classified `kommunale_vorlage`, derive `unresolved`, and are held with
`doctype_out_of_domain`. Nothing was auto-approved.

**How much of that is judgement, and how much is a lookup.** Taken alone, the
sentence above is close to a tautology: the classifier finds a Beratungsfolge,
maps it to a DocType, and *that DocType hardcodes `unresolved`*. It shows the
wiring is connected. It does not show the pipeline would refuse a document it had
no prepared answer for. So the same 23 were run again with `kommunale_vorlage`
removed from the enum **and from the constrained-decoding grammar**, leaving only
the two Verwaltungsakt DocTypes and `unknown` (`pnpm oparl:no-vorlage`):

| outcome, enum disabled | documents |
|---|---|
| refused as `unknown`, on page evidence | 23 / 23 |
| misclassified as a Verwaltungsakt | 0 / 23 |

**The refusal survives losing the enum**, and it is reached by reading the page:
rule 2 — no Rechtsbehelfsbelehrung, therefore not a Verwaltungsakt for this
evaluation. That is a stronger claim than run 2 could make.

**It is still not a signal-driven refusal, and the corpus never asked a hard
question.** Two things a reader is entitled to before quoting the row above:

- The confidence signals adjudicated nothing. Classification short-circuits
  before extraction, so `schema` and `rules` are `0.000` as a structural
  consequence of no fields existing — not as an assessment of any. The gate was
  never the deciding component on any of the 23.
- These documents are nowhere near the decision boundary. **0 of 23 carry a
  remedy heading, 0 of 23 name `Einspruch` or `Widerspruch` anywhere, and 0 of 23
  contain the string `rechtsbehelf` at all.** A council paper that quoted a model
  remedy clause — a Vorlage about a Satzung, say — would reach the remedy-phrase
  rules instead, and this corpus contains no such document. That path is untested
  on real documents.

The V2 run record carries the full detail and a worked example.

**One field of the three is scored.** The other two are excluded, and the reason
matters more than the number.

| field | precision | recall |
|---|---|---|
| issuing_authority | 0.200 | 0.154 |

**Regenerated 2026-08-04**, from `0.222` — one document at n=13, which is the
7.7 points § How much these numbers move between runs prices.

**Excluded from scoring — the ground truth measures a different concept:**

- **`aktenzeichen`** — OParl `Paper.reference` is a *Drucksachennummer*, the id of
  a paper inside a council information system. The pipeline extracts the
  reference printed on the page, and a council paper routinely carries both.
- **`bescheid_date`** — OParl `Paper.date` is the paper's date of record in the
  council database. The pipeline extracts the Bescheiddatum printed beside the
  letterhead, and nothing requires the two to be the same day.

There is also **no deadline ground truth here at all**: OParl has no
statutory-period field, and the `expected_deadline: null` on every row comes from
*this repo's* rule that a Vorlage has no period — so scoring against it would be
scoring the pipeline against itself.

Until run 3 these three exclusions were published as `0.000/0.000`, which reads
as "extraction failed". Extraction was never tested. A wrong number in your own
disfavour is still a wrong number, and an evaluator who works out why has to
re-derive everything else here from scratch. `pnpm validate:golden` now prints a
validity flag and a justification for every field of every corpus;
`src/golden/validity.ts` is the contract and `docs/BENCHMARKS.md` carries the
original evidence.

## 3. The synthetic corpus

Generated by this repo, so ground truth is known by construction — including the
statutory deadline, which no public corpus carries. It measures **the harness**,
and it is the only corpus that can measure the deadline engine end to end.

| field | precision | recall |
|---|---|---|
| issuing_authority | 0.714 | 0.500 |
| aktenzeichen | 0.933 | 0.933 |
| bescheid_date | 1.000 | 0.933 |
| deadline_end | 1.000 | 0.533 |

`n = 33` documents in the dev split, of which **30 carry field labels** and are
scored (the other three are the adversarial tier — an empty PDF, an encrypted
one, an over-long one — which carry no fields to be right about). Extraction by
`Qwen3.6-35B-A3B` over `llama-server`, locally. **Regenerated 2026-08-04** by
`pnpm readme:numbers`, from the run record that pass left on disk.

**Every one of the 33 produced a result.** That sentence is new, and the previous
version of this page is the reason it is worth stating: it reported seven
documents with no result at all and attributed them to *"the adapter's
120-second ceiling"*. The ceiling was real and has been raised to ten minutes
(§ When the model fails mid-run), but it was **not** what dropped those
documents; the corrected account is under § How much these numbers move between
runs. Every recall
figure above is therefore computed over a complete corpus for the first time
since run D, which is most of why the three that were depressed have recovered.

### The deadline claim, stated precisely

`deadline_end` precision is 1.000 and **recall is 0.533**: of the deadlines this
corpus says exist, the pipeline derived slightly over half and produced nothing
for the rest. No deadline it did derive disagreed with the label — and, at every
threshold in the sweep, **`wrong deadlines passed` is 0**. It is tempting to
compress that to "the pipeline never produced a wrong deadline", and that
sentence is true and still worth reading carefully — it answers for a bare
majority of them, which is part of why it is never wrong.

**And it rests on ground truth this repo wrote.** The synthetic corpus is the
only one here carrying a labelled Frist — no public corpus of German
administrative notices does — and its labels come from the generator's own
implementation of the statute. That is a twin of the engine being scored,
sharing one author's reading of §§ 122/355 AO and of the Länder holiday tables.
Agreement between them is agreement between two implementations of one reading,
not agreement with the statute.

So the honest claim is narrower and still worth making: **the refusal path
works**, the statutory arithmetic is verified against the statute in unit tests
(§ Why the deadline engine is verified, not measured), and both statements are
measured on a corpus this project generated. Nobody outside it has checked a
single one of the answers the pipeline gave.

Why it declines most: `issuing_authority` recall 0.500. The deadline needs a
Bundesland, the Bundesland needs the authority, and the degraded tier's stamp
lands on the letterhead. With the corpus complete, that cause is no longer mixed
with anything else and the split is exact:

| dev tier | authority matched the label | how the rest failed |
|---|---|---|
| clean | **15 / 15** | — |
| degraded | **0 / 15** | 9 extracted nothing; 6 extracted a truncation |

**Every single authority miss is a degraded-tier OCR failure, and none of them is
a missing result.** The six truncations are what the damage looks like up close —
`Finai` for `Finanzamt Köln-Süd`, `Stadt Münst` for `Stadt Münster`, `Finanza` for
`Finanzamt Berlin-Mitte`, and `Rathausplatz 2` for `Stadt Freiburg im Breisgau`,
which is the street below the letterhead read in place of the authority on it.
Not a prompt miss, not a registry gap (measured in passes R5 and V3). Recall is
`15/30` and precision `15/21` — exactly the clean tier, and exactly nothing else.

**One degraded document was admitted, and it is worth reading.**
`syn-1-001-degraded` extracted `Rathausplatz 2` as its authority and still passed
the gate at 0.94 — and still derived **the right deadline**, because the Land
came from the open-world city/PLZ cascade in `src/rules/land.ts` rather than from
the authority registry. A wrong authority string did not produce a wrong Frist.
That is the fallback working as designed, and it is also the reason
`authority_known` is an informational check rather than a blocking one.

### The bottleneck, and a measured fix that is not switched on

`issuing_authority` recall gates everything downstream, and R5 established that
the dev-split mismatches are all the same thing: a stamp across the letterhead.
Not a prompt miss, not a registry gap.

Run 3 built the fix R5 scoped and declined to build — a **selective second
opinion**: when tesseract's confidence over the letterhead falls below a
threshold, re-read *that region only* with the local vision model and use its
answer for `issuing_authority` alone. The other two fields keep tesseract's
reading. Measured on the dev split, both arms scored on the same 33 documents,
the trigger firing on 15 of them (`pnpm eval:authority-ab`):

| figure | before | after |
|---|---|---|
| `issuing_authority` recall | 0.500 | **0.967** |
| `deadline_end` recall | 0.567 | **0.900** |
| coverage at 0.85 | 0.485 | 0.455 |

Both columns come from one stored A/B run and are pinned to it, which is why the
`before` arm reads `0.500` rather than the `0.400` in the table above: the two
figures are from different runs, and re-running the A/B to make them agree would
be re-measuring the fix to tidy a number. The comparison that matters is
within-row — same documents, same pass, one variable.

**It is off by default, and the numbers above this line are the default path.**
Four reasons, and the first two are the ones that matter:

1. **Coverage cannot rise, by construction.** The vision model reports no
   confidence, so a field it sources carries `ocr_confidence: null`, the
   document's OCR signal becomes unavailable, and the gate holds it. The
   fallback buys recall and pays in review load — 15 more documents a human
   reads. Whether that is a good trade is an operational decision, not one this
   repo can make from a metrics table.
2. **The damage it beats is synthetic.** The degraded tier's stamp is a grey
   rectangle this repo's own generator draws. Recovering a letterhead from under
   it is not evidence of recovering one from a real scanner artefact — and on
   real scans the same model *loses* to tesseract, 0.690 to 0.846.
3. Turning it on would change every figure on this page, which is a
   re-measurement rather than a flag.
4. It adds a hard dependency on a served vision model. That degrades cleanly —
   an unreachable model costs the fallback, not the document — but a default
   should not need one.

The V3 run record carries the full argument.

### The gate, split by tier

Pooled coverage describes nothing. Split:

| tier | admitted | of | rate |
|---|---|---|---|
| clean | 15 | 15 | **1.000** |
| degraded | 1 | 15 | 0.067 |
| adversarial | 0 | 3 | 0.000 |

**The gate admits 100% of clean documents and holds 93.3% of degraded ones.**
Both rates are pinned by a test with a **one-document** band — see the caveat
below for why the unit is documents and not percentage points.

**The denominators are 15 and 15 again**, which is the point of this run: they
were 12 and 11 while seven documents had no result, because a document the
pipeline never finished is not a document the gate decided about and padding
either column with it would be inventing a decision. Now none is missing, so
nothing is being left out of either column. **Regenerated 2026-08-04**, from
`0/11` degraded admitted — the one admission is `syn-1-001-degraded`, read two
sections up.

### Why the deadline engine is verified, not measured

No public corpus of German administrative notices carries a labelled Frist, and
this repo may not write one — the agent never labels a document it did not
generate. So the statutory arithmetic is verified **against the statute, in unit
tests**: service fiction, working-day shift, per-Bundesland holidays, the
2025-01-01 PostModG boundary. Those tests are where the claim "the arithmetic is
right" actually lives.

`deadline_end` above is *measured* only on the synthetic corpus, and the
generator's implementation there is a **twin, not an independent check** — same
author, same reading of the statute. It catches a divergence between the two
implementations and nothing that both get wrong together. The unit tests and the
twin are two different kinds of evidence and neither substitutes for a labelled
real corpus (a post-run human task).

Working a statute into a unit test is implementing a rule. It is not labelling.

### How much these numbers move between runs

**They move.** Six full runs on the same machine, same GGUF, same prompt,
`temperature: 0` — differing only in that `llama-server` was restarted between
them. Column F is the one this page now quotes; E is the run whose seven missing
documents this one recovered, D was run 3's closing verification, and C the
column quoted before 2026-08-04.

| figure | run A | run B | run C | run D | run E | run F |
|---|---|---|---|---|---|---|
| synthetic `issuing_authority` precision | 0.714 | 0.750 | 0.750 | 0.750 | 0.857 | **0.714** |
| synthetic `aktenzeichen` precision | 0.933 | 0.933 | 0.966 | 0.966 | 0.955 | **0.933** |
| synthetic `deadline_end` recall | 0.567 | 0.533 | 0.567 | 0.533 | 0.400 | **0.533** |
| degraded documents held | 14/15 | 15/15 | 14/15 | 15/15 | 11/11 | **14/15** |
| documents with no result | 0 | 0 | 0 | 0 | 7 of 33 | **0 of 33** |
| OParl `issuing_authority` precision | 0.333 | 0.200 | 0.222 | — | 0.200 | **0.200** |
| XFUND tesseract accuracy | 0.846 | 0.846 | 0.846 | 0.846 | 0.846 | **0.846** |
| XFUND vision-model accuracy | 0.689 | 0.690 | 0.690 | — | 0.690 | **0.690** |

Run D was the useful one for a sceptic: it regenerated the corpus from scratch,
re-ran every stage, and reproduced three of the four synthetic figures **exactly**,
moving the other two by one document each. (`—` where a run has no figure for
that arm: `pnpm demo` rebuilds only the synthetic corpus, so after a reset the
OParl and vision arms stay empty until `pnpm fetch:oparl` and
`pnpm eval:ocr --engine=local,vlm` run again, and run D re-derived only the
tesseract one.)

**Run E is the one to read as a warning, and run F is what it took to clear
it.** E was the first run in which the local server failed to answer at all for
part of the corpus. This page then published `deadline_end` recall `0.400` and
attributed the loss to the adapter's 120-second ceiling. F raised that ceiling to
ten minutes and re-ran, and **found that the ceiling had never been the cause** —
every one of E's and F's dropped documents was cut at 304–306 seconds by a
dropped connection in the model gateway, not by an abort at any adapter timeout.
The row above is renamed from
*model timeout* accordingly, because it was not one.

**What run F is evidence of.** Every figure it moved, it moved back into the band
runs A–D had already established: `issuing_authority` precision returned to run
A's `0.714` exactly, `deadline_end` recall to B and D's `0.533` exactly, degraded
held to A and C's `14/15` exactly. A column that lands on three prior runs' values
after an intervention that changed no extraction logic is the strongest available
evidence that **run E's outlier was the artefact and not the model** — and that
the artefact was, for one release of this page, published as a finding about the
pipeline.

llama.cpp is not bit-reproducible across server restarts — slot and batch state
differ — so a borderline document extracts differently and flips one gate
decision. At n=15, **one document is 6.7 points**; on the field table (n=30) one
document is 3.3; on the OParl arm (n=13) one document is 7.7. The small-n corpora
move most, and a run that loses documents makes them smaller still — which is the
second reason the missing-result row sits in the table beside the figures rather
than in a footnote. **Tesseract, being deterministic, returned 0.846 on all six
runs** — the control that shows the movement is the model and not the harness.

Read the field figures to two significant figures at best, and read the OParl
ones (n=13) as indicative only. The claims that survive this are the structural
ones: **no derived deadline disagreed with its label** (on the corpus this repo
generated — § The deadline claim, stated precisely), **every out-of-domain
document refused**, and **tesseract ahead of the vision model by ~15 points on
real scans**.

This is also why the gate's headline rates are pinned in *documents* rather than
percentage points — a ±5-point band was narrower than one document, so no run
could satisfy it except by luck.

> **Every number on this page is generated from committed run records.**
> `src/meta/readme-numbers.test.ts` fails if any of them drifts. The one
> exception is § 4's rubric counts, which are not metrics and are not in
> `run-numbers.json`; they are stated with the command that reproduces them.

### What the harness caught

The first OCR A/B run reported **0.846 for both engines, with byte-identical
per-page scores** — a comparison that looked real and agreed to three decimal
places. `scoreEngine` had let the cache pick its own adapter, so scoring the
vision model on a machine configured `OCR_ADAPTER=local` read tesseract's cache:
one engine measured against itself. The identical per-page scores are what gave
it away, and the fix was to key the cache namespace on the engine name.

Recorded because it is the best evidence here that the evaluation is real. A
harness that never catches anything is decoration, and this one caught a bug that
would otherwise have shipped as a headline finding.

## 4. Generation — summary, action items, client email draft

For any document **the gate admits**, one local model call produces three things
for the nominal end user: a plain-language summary, a list of next steps, and a
draft email to the client. Everything above this line is measurement; this is the
one output that is text rather than a number, and it is treated differently for
exactly that reason.

Three properties are worth stating before any figure.

- **A held document gets nothing.** Not a shorter summary, not an empty one — no
  summary key at all, and no file on disk. Producing a fluent client email about
  a document the pipeline could not read is the single worst thing this repo
  could ship, and absence is the only shape that cannot be mistaken for output.
- **The Aktenzeichen and the Bescheiddatum are not written by the model.**
  `src/generate/generate.ts` composes the subject line from the extracted values,
  verbatim, and the prompt tells the model not to write them. A model asked to
  copy a file number will occasionally copy it wrong, and a client email carrying
  a wrong one is worse than a client email carrying none.
- **Nothing here can move a metric.** Generated text is written to
  `$DATA_DIR/generated/`, never into a result file, and generation is not on the
  `pnpm demo` path. Every figure in § 1–3 is what it was before this section
  existed.

```
pnpm generate --split=dev      # generate, store, and score
pnpm generate --score-only     # re-score what is stored, no model
```

### The rubric, and what it is not

There is no labelled "correct summary" for any document in any of these three
corpora, and no procedure here could produce one — a summary has many correct
forms, and grading one against a single reference would measure agreement with
whoever wrote the reference. So the generated text is **not** scored the way
§ 1–3 score extraction. It is not scored against ground truth at all.

What runs instead is a rubric: four properties the text either has or does not
have, counted out of n, each failure named.

| Check | Met |
|---|---|
| deadline named | 16 / 16 |
| authority named | 16 / 16 |
| no legal conclusion asserted | 16 / 16 |
| remedy matches the statutory branch | 15 / 16 |

`n = 16`, and **`failed (model could not answer): 0`** — the gate admitted 16
dev-split documents and all 16 have stored text. The previous pass reported
`n = 11` of 12 admitted, with one document, `syn-1-001`, that never got an answer
out of `llama-server` across two attempts. It answers now (§ When the model fails
mid-run). A generation prompt carries the whole page plus a facts block and asks
for three long answers, so it is the most expensive call this repo makes, and it
is the call the gateway defect (run F) hit hardest.

**Check four failed once, and that is the instrument working.** `syn-1-006`'s
second action item reads *"Reichen Sie bei **Widerspruch** einen formellen
**Einspruch** beim Finanzamt ein"* — the remedy it tells the client to lodge is
`Einspruch`, correctly, and it says so three times across the three surfaces. The
`Widerspruch` is the ordinary German noun for an objection, not the name of the
municipal remedy. This is **the exact false positive this section already
predicted in writing** before it had an instance, and it is left failing: a check
loosened the first time it costs a point is not a check. Read the count as
"15 of 16 texts name no remedy other than the statutory one, and the sixteenth
names the statutory one while using a homonym beside it".

Reproduce with `--score-only` above; these figures are the only ones on this page
`src/meta/readme-numbers.test.ts` does not pin, because they are not measurements
and `run-numbers.json` is the metric surface.

Read the table as what it is. A met check says the text did a required thing. It
does not say the text is good — and the rest of this section is the record of a
run where the count said 12/12 and two of the drafts were wrong.

### The check that had to be added, and why

The rubric shipped with three checks. On the first generation pass every one of
the twelve admitted documents met all three — `12 / 12`, three times over — and
**two of those twelve told the client to lodge the wrong remedy**. The remedy
against a Grundsteuermessbescheid is an `Einspruch` under § 355 AO, the provision
the pipeline's own `rule_applied` line names. Both said `Widerspruch`, which is
the remedy against a municipal notice.

The count did not catch it and could not have: none of the three checks looked at
the remedy, the schema cannot express it, and the prompt never named it. **What
caught it was reading the output.** That is the uncomfortable part and it is the
reason this section exists — a rubric is an instrument, and an instrument tells
you only what it was built to measure.

So two things changed, and the second is what makes the first testable:

- **`prompts/generate.v2.md`** states the remedy as a fact. The facts block gains
  a `Statthafter Rechtsbehelf` line, derived from `rule_applied` by
  `remedyForRuleApplied` in `src/rules/deadline.ts`, and the prompt forbids the
  other remedy by name. The model is no longer inferring it.
- **Check four** grades the produced text against that same derivation. Same
  function on both sides, so the constraint and the check cannot drift apart —
  and the check is still failable, because it reads what the model wrote, not
  what the prompt asked for.

| | drafts naming the wrong remedy | of |
|---|---|---|
| before — `generate.v1`, three checks | **2** | 12 |
| after — `generate.v2`, four checks | **0** | 11 |
| again — `generate.v2`, a second pass on a complete corpus | **0** | 16 |

Every count is check four applied to stored text; the before figure is the v1
drafts re-scored, which is what `--score-only` is for. The two failures were
`syn-1-020`, which said `Widerspruch` in its draft, and `syn-1-014`, which said
`Einspruch` in its draft and `Widerspruch einlegen` in the summary the client
reads first. Check four reads the summary, the action items and the draft for
that reason: a draft-only check would have caught one of the two and reported the
job done.

**The third row is the one that adds evidence.** The `0 of 11` was a single pass
on an incomplete corpus, and "the error was not found again" is a weak claim to
rest on eleven documents. Sixteen documents later, on a corpus with nothing
missing and a regenerated set of drafts, no text names a remedy other than the
one its branch gives. The one check-four failure in that pass, `syn-1-006`, is
the homonym described above and not a wrong remedy — counted as a failure in the
table at the top of this section, and excluded from this one, because these two
tables ask different questions and conflating them is how a rubric starts
flattering itself.

**Three things this did not fix, stated because the count now looks clean. One
of them has since been fixed; the other two have not.**

1. **Check four matches the remedy nouns, not the verbs — still open.**
   `Einspruch` and `Widerspruch` are terms of art; `widersprechen` is ordinary
   German for "to object", and the worked example below still uses it. A lawyer
   would tighten that sentence. The check scores it met. Widening it to verb
   stems was considered and not done: `widersprechen` is also what two values do
   when they disagree, and a check that fails a correct sentence is worse than
   one that misses a loose one. The hole is named here rather than closed
   quietly — and its mirror image, the check firing on the *noun* used in the
   ordinary sense, has since cost `syn-1-006` a point at the top of this section.
   Both directions of the same homonym, both published.
2. **`authority named` fell from 12/12 to 10/11 — since fixed, as a matcher bug.**
   `syn-1-014` wrote *des **Finanzamts** Berlin-Mitte* — correct German,
   genitive — and `normaliseAuthority` folded case, dashes and whitespace but not
   inflection, so the substring match missed. The draft named the authority; the
   check said it did not. It was left failing at the time, because a rubric
   edited to make its own numbers look better is not an instrument any more —
   and then fixed in its own pass, as what it was: **a bug in the matcher, not a
   tuning of the check.** `normaliseAuthority` now folds the genitive `-s`/`-es`
   on the `Amt` family, with tests covering `Amt`/`Finanzamt`/`Landesamt`, a
   negative case proving it does not merge two different authorities, and a
   compound case proving it does not reach inside `Amtsgericht`. On the same
   eleven stored drafts, unchanged, the count went **10/11 → 11/11**. Nothing
   else about the rubric moved.
3. **`generate.v2` was not measured against `generate.v1` on matched text — still
   true.** The corpus was regenerated between the passes and the admitted set
   moved, so the before and after columns above are not the same twelve
   documents. The remedy count is robust to it — zero across every tax notice in
   two separate passes now — but no claim here needs a tighter reading than "the
   error was present, and after the change it has not been found again".

### The worked example — `syn-1-020`, corrected, beside the draft it replaces

A Grundsteuermessbescheid from Finanzamt Hannover-Nord, admitted at
`document_confidence` 0.98, deadline derived as 2025-12-10 under
`§ 122 Abs. 2 Nr. 1 AO / § 108 Abs. 3 AO / § 355 Abs. 1 AO`. Generated by
`Qwen3.6-35B-A3B` over `llama-server`, needing no schema repair
(`repaired: false`).

**This is the text currently on disk**, from the pass described at the top of
this section — not the one the previous release of this page quoted. Same
document, same extracted facts, same 4/4; different words, because
`temperature: 0` does not make `llama-server` bit-reproducible across restarts.
It is reprinted rather than left stale so that everything quoted here can be
reproduced with `pnpm generate --score-only` against the tree as it stands.

#### What `generate.v2` produced

**Summary**

> Das Finanzamt Hannover-Nord hat den Grundsteuermessbetrag für Ihr Grundstück in
> Hannover festgesetzt. Die Behörde hat dabei einen Betrag von 170,90 Euro
> ermittelt. Gegen diesen Bescheid können Sie innerhalb eines Monats
> widersprechen. Die Frist zur Reaktion endet am 10.12.2025. Bitte prüfen Sie
> zeitnah, ob Sie den Bescheid akzeptieren oder rechtliche Schritte einleiten
> möchten.

**Action items**

> 1. Prüfen Sie bis zum 10.12.2025, ob ein Einspruch gegen den Bescheid eingelegt
>    werden soll.
> 2. Reichen Sie den Einspruch bei Bedarf schriftlich bei der Behörde ein.
> 3. Informieren Sie uns über Ihre Entscheidung, damit wir die weiteren Schritte
>    koordinieren können.

**Draft reply**

> Betreff: Bescheid vom 2025-11-06, Aktenzeichen 961 665 93904
>
> Sehr geehrte Damen und Herren,
>
> wir haben einen Bescheid der Finanzamt Hannover-Nord erhalten, der den
> Grundsteuermessbetrag für Ihr Grundstück festlegt. Die Frist zur Einlegung des
> statthafter Rechtsbehelf, also des Einspruchs, endet am 10.12.2025. Bis zu
> diesem Datum ist zu prüfen, ob der Bescheid angefochten wird. Bitte teilen Sie
> uns mit, wie Sie verfahren möchten, damit wir die notwendigen Schritte
> einleiten können.
>
> Mit freundlichen Grüßen

**Its rubric result** — the `detail` string each check returns, verbatim.

| Check | Met | Why |
|---|---|---|
| deadline named | yes | the draft writes the deadline as 10.12.2025 |
| authority named | yes | the draft names Finanzamt Hannover-Nord |
| no legal conclusion asserted | yes | none of the listed verdict phrases appears in the summary, the action items or the draft |
| remedy matches the statutory branch | yes | names Einspruch, which is the remedy under § 122 Abs. 2 Nr. 1 AO / § 108 Abs. 3 AO / § 355 Abs. 1 AO |

Four out of four. The subject line carries `961 665 93904` and `2025-11-06`
exactly as extracted, so no identifier was transcribed by the model. The deadline
is the one the rule engine derived, not one the model computed. The remedy is the
one the statute gives, and it is named three times.

**Three residues in four out of four**, which is the reason this is printed in
full rather than summarised:

- `widersprechen` again, in the summary — item 1 above, in the text it comes from.
- *innerhalb eines Monats* is the model asserting the statutory **period**, which
  no check reads. It happens to be right here. Nothing in the rubric would have
  noticed if it were not, because the deadline check reads the *date* and the
  date is composed from the rule engine's derivation.
- *des statthafter Rechtsbehelf* is not grammatical German — it wants
  *des statthaften Rechtsbehelfs*. No check reads a sentence for grammar, and a
  client email is exactly where that shows.

#### What `generate.v1` produced for the same document

Kept because a corrected example alone proves nothing: this is what scored 3/3.
**Transcribed from the `generate.v1` pass**, which is the one artefact on this
page that is not on disk — `pnpm reset` cleared `$DATA_DIR/generated/` on the way
to the run above, and `generate.v1` is not rerun. It is a historical record, and
labelled as one rather than presented as reproducible.

**Summary**

> Das Finanzamt Hannover-Nord hat den Grundsteuermessbetrag für Ihr Grundstück in
> Hannover festgesetzt. Der festgesetzte Betrag beträgt 170,90 Euro und dient als
> Grundlage für die spätere Steuerbescheinigung der Gemeinde. Gegen diesen
> Bescheid können Sie innerhalb eines Monats nach Erhalt widersprechen. Die Frist
> zur Einlegung des **Widerspruchs** endet am 10.12.2025. Es ist wichtig, dass Sie
> diese Frist einhalten, um Ihre Rechte zu wahren. Bitte prüfen Sie zeitnah, ob
> eine Reaktion erforderlich ist.

**Action items**

> 1. **Widerspruch** gegen den Bescheid bis zum 10.12.2025 beim Finanzamt
>    Hannover-Nord einlegen
> 2. Prüfen, ob der festgesetzte Grundsteuermessbetrag von 170,90 Euro korrekt ist
> 3. Unterlagen zur wirtschaftlichen Einheit und zum Grundstückswert sichten
> 4. Entscheidung über die Einlegung des **Widerspruchs** mit uns abstimmen

**Draft reply**

> Betreff: Bescheid vom 2025-11-06, Aktenzeichen 961 665 93904
>
> Sehr geehrte Damen und Herren,
>
> wir haben einen Bescheid der Behörde Finanzamt Hannover-Nord erhalten. Darin
> wird der Grundsteuermessbetrag für Ihr Grundstück festgesetzt. Sie müssen bis
> zum Fristende 10.12.2025 reagieren, indem Sie gegebenenfalls **Widerspruch**
> einlegen.
>
> Mit freundlichen Grüßen

**Its rubric result under the three checks it was scored by** — all met. Under
check four it does not survive:

| Check | Met | Why |
|---|---|---|
| deadline named | yes | the draft writes the deadline as 10.12.2025 |
| authority named | yes | the draft names Finanzamt Hannover-Nord |
| no legal conclusion asserted | yes | none of the listed verdict phrases appears in the summary, the action items or the draft |
| remedy matches the statutory branch | **no** | names Widerspruch; the remedy under § 122 Abs. 2 Nr. 1 AO / § 108 Abs. 3 AO / § 355 Abs. 1 AO is Einspruch |

Emphasis added to the four `Widerspruch`s; the rest is verbatim. The summary also
calls what the municipality issues afterwards a `Steuerbescheinigung`; it is a
`Grundsteuerbescheid`, and **nothing here catches that** — it is a wrong noun in
a sentence no check reads for meaning. The v2 pass happens to write
`Grundsteuer der Gemeinde` instead, which is right, and the rubric would have
scored either.

That is the shape of the whole section. Three checks passed a document a lawyer
would send back; reading it found the error; check four now fails it by name and
the count went to zero; and one error in the same paragraph is still invisible to
every check there is. The rubric answers "did the text do the things a text has
to do". It does not answer "is the text correct", nothing here does, and the
examples are printed in full so a reader can reach the verdicts the count cannot.

## Quickstart

| Step | Command |
|---|---|
| 1 | `pnpm install` |
| 2 | `pnpm run doctor` |
| 3 | `pnpm demo` |
| 4 | `pnpm eval --all` |
| 5 | `pnpm explain <doc-id>` |

`pnpm run doctor` self-heals `.env` and prints every backend it probed and which
adapter bound to it. `pnpm demo` generates the corpus, runs the pipeline and ends
on the metrics table. `pnpm eval --all` prints all three corpora, separately.

> `doctor` is a reserved pnpm subcommand, so it is invoked as `pnpm run doctor`.
> Every other command works as `pnpm <command>`.

To reproduce the real-corpus rows, which need a network fetch once:

```
pnpm fetch:benchmark --set=xfund-de   # 264 MB, hash-verified, git-ignored
pnpm fetch:oparl                      # 23 PDFs from 4 municipal endpoints
pnpm eval:ocr --engine=local,vlm      # the A/B table above
```

## Everything runs locally

No hosted service is in the compute path, and adding one would be a change to
this project's terms rather than a setting. OCR is a `pdfjs-dist` text layer,
vendored `tesseract.js`, or a locally-served vision model; inference is
`llama-server` on this machine. The network is used to *acquire* documents —
XFUND's release, municipalities' OParl endpoints — and never to process them.

## Commands

| Command | What it does |
|---|---|
| `pnpm run doctor` | Resolves `.env`, creates `$DATA_DIR`, probes Ollama, prints the resolved config as JSON |
| `pnpm demo` | generate → fetch → assign → pipeline → eval, ending on the metrics table |
| `pnpm demo:mini` | the same five steps over **2** documents in a `data/mini-demo/` sandbox — for checking a backend, not for numbers |
| `pnpm generate:corpus` | Writes the synthetic corpus and its ground truth |
| `pnpm fetch:corpus` | Resolves the manifest into `$DATA_DIR/corpus/`, verifying SHA-256 |
| `pnpm assign:splits` | Writes `golden/splits.json` from the pure hash function |
| `pnpm validate:golden` | Checks the labels and reports per-split counts |
| `pnpm pipeline` | Runs every manifest document end to end; `--adapter=<name>` overrides `LLM_ADAPTER` |
| `pnpm ocr <doc-id>` | OCR one document |
| `pnpm classify <doc-id>` | Classify one document |
| `pnpm extract <doc-id>` | Extract one document's fields |
| `pnpm eval --split=dev` | Per-field precision and recall |
| `pnpm eval --sweep` | The threshold trade-off table |
| `pnpm eval --all` | Every corpus separately, each with its ground-truth source and its excluded fields |
| `pnpm oparl:no-vorlage` | Re-runs the OParl corpus with `kommunale_vorlage` disabled — the out-of-domain result without the enum |
| `pnpm eval:authority-ab` | The dev split with and without the letterhead second opinion, on a matched document set |
| `pnpm explain <doc-id>` | One document's derivation as a numbered trace |
| `pnpm queue` | Held documents, worst first, each with its reason |
| `pnpm generate` | Summary, action items and a client email draft for every gate-admitted document, then the rubric — § 4. Off the `pnpm demo` path on purpose, so generation cannot move a metric. Not to be confused with `generate:corpus`, which writes documents rather than drafts |
| `pnpm llm:probe` | One constrained-decoding round trip against the configured LLM |
| `pnpm smoke` | Walks the seven demo steps and asserts on each |
| `pnpm console` | Local operator console at `http://127.0.0.1:4174` — run and configure the pipeline in a browser |
| `pnpm reset --yes` | Clears `$DATA_DIR`, **keeping** `benchmarks/`, `cache/ocr-vlm/`, `runs/` and the derived XFUND benchmark record; leaves `golden/` and `prompts/` untouched. `--all` drops those as well |
| `pnpm test` | The suite |
| `pnpm typecheck` | Types |
| `pnpm lint` | Lint |

## Windows output

Piping or capturing any command's output on Windows renders **ASCII, not
UTF-8, by default** — `§`→`Par.`, `ü`→`ue`, `→`→`>`, and so on. Interactive use
is unaffected: a console window writes through `WriteConsoleW`, which bypasses
the code page entirely, so a bare `pnpm explain <doc-id>` always shows the real
`§`/`ü`/`→` characters. The mangling begins only once stdout stops being a
console — a pipe, `| clip`, a captured log file, a CI run — which is exactly
the situation `--utf8` and `OUTPUT_ENCODING=utf8` exist to opt back out of.

| Situation | What to do |
|---|---|
| Piped or captured output on Windows, ASCII is fine | Nothing — this is the default |
| Need the exact UTF-8 bytes in a pipe or capture | `--utf8`, or set `OUTPUT_ENCODING=utf8` |
| Want ASCII on a platform that would not otherwise trigger it | `--ascii`, or set `OUTPUT_ENCODING=ascii` |
| Want UTF-8 in an interactive terminal that shows it wrong | `chcp 65001` — a bare `pnpm explain <doc-id>` already renders correctly on a modern Windows console without it, but older terminal hosts can need it |

```powershell
pnpm explain <doc-id> --utf8 | Out-File -Encoding utf8 trace.txt
```

**On Windows PowerShell 5.1** (the version that ships with Windows — check
`$PSVersionTable.PSVersion`), the recipe above needs one more line first, or
`Out-File`/`Select-String`/anything else downstream in the pipeline re-decodes
the child process's UTF-8 bytes using the console's own code page before
`--utf8` gets a say:

```powershell
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
pnpm explain <doc-id> --utf8 | Out-File -Encoding utf8 trace.txt
```

Running `chcp 65001` alone does not fix this particular case — PowerShell 5.1
reads the console encoding once at startup and does not notice a code page
changed underneath it afterwards. PowerShell 7+ does not have this problem
(`pwsh` defaults to UTF-8 throughout).

**PowerShell 5.1's `>` redirect is a separate, unreachable-from-Node
problem.** `>` always writes UTF-16LE-with-BOM regardless of what the process
sends it, or what `[Console]::OutputEncoding` is set to — the shell's own
redirect encoding, not something a Node process can override. Use
`| Out-File -Encoding utf8` instead, as above (PowerShell 7+'s `>` already
defaults to UTF-8, so this only matters on 5.1). `--utf8` / `OUTPUT_ENCODING=utf8`
fixes the *pipe* half of this problem; the
redirect half is a shell behaviour this repo cannot reach into and fix.

## Backing it up

Two directories matter, and neither is regenerable:

- **`golden/`** — the ground truth, the conventions and the seal. Losing it means
  every number becomes uncomparable to every other number.
- **`prompts/`** — versioned and never edited in place; a result is only
  meaningful next to the prompt version that produced it.

**Four things under `$DATA_DIR` are not cheaply regenerable either**, and
`pnpm reset` keeps them by default:

- **`data/benchmarks/`** — 264 MB of third-party archive. Rebuilding it needs the
  network, which nothing else here requires.
- **`data/cache/ocr-vlm/`** — the vision model's OCR over 250 documents.
  Rebuilding it means loading a multi-gigabyte model again.
- **`data/runs/`** — experiment run records, such as the OParl pass with
  `kommunale_vorlage` disabled. Rebuilding one needs a live LLM backend, and
  `run-numbers.json` reads the newest to pin a figure this README states.
- **`data/results/ocr-benchmark-xfund-de.json`** — the XFUND-DE A/B record § 1 is
  pinned to. It is *derived*, not fetched, and rewriting it re-scores 199 pages
  out of the archive above. `reset` was keeping the expensive input and deleting
  the expensive output.

`pnpm reset --all` removes those too, and says so before it does. Each was found
the expensive way, the last of them twice: `pnpm smoke` starts from a clean
state, so the gate this README requires was deleting the record this README
states, and a `pnpm readme:numbers` run straight afterwards duly produced an
empty OCR block — which would have deleted § 1, the strongest evidence here.
That was worked around by hand once. A gate needing a manual step to not destroy
a published figure is the defect, not the manual step.

Everything else under `$DATA_DIR` (default `./data`) is regenerable: `pnpm reset --yes`
then `pnpm demo`. To keep the *results* as well, copy `$DATA_DIR/results/` — it
holds the per-document records and the `eval-*` run records. `test-fixtures/` is
the suite's own disposable copy of all of the above; delete it whenever you like.

```
cp -r golden/ prompts/ data/results/ /somewhere/safe/
```

Two files here can hold a person's time: `golden/labels.jsonl`, and
`manifest.json` once its rows are real document URLs someone chose by hand.
Three mechanisms keep them from being overwritten by accident:

- **The suite never touches either.** `pnpm test` runs against `test-fixtures/`
  via `$GROUND_TRUTH_DIR`, so measuring the ground truth cannot destroy it.
- **The generator refuses over human labels.** Any row saying `provenance: human`
  — or any row whose provenance cannot be read at all — makes `pnpm demo` and
  `pnpm generate:corpus` stop with `LabelsNotSynthetic` before writing anything,
  PDFs included. `pnpm generate:corpus --overwrite-human-labels` is the
  deliberate way past it.
- **The generator refuses over a curated corpus.** `manifest.json` states its own
  `provenance`, and `human` (or an unreadable one) stops the same two commands
  with `ManifestNotSynthetic`. This is the guard that covers the gap between the
  two: a curated document list is human work from the moment it is written, and
  the first human *label* does not exist until fetching and reading are done.
  `pnpm generate:corpus --overwrite-human-corpus` is the way past it, and it is
  deliberately a second flag — authorising the loss of labels is not authorising
  the loss of the document list.

## The adapter boundaries

Run 1 said "local now, **Azure later**", and named Azure Document Intelligence
and Azure OpenAI as the run-2 implementations.

**Run 2 cancelled that.** Locked decision 9: a real local model now runs, so the
local stack is the product rather than a substitute for one. There is no
`AzureDiAdapter`, no `AzureOpenAiAdapter`, no cloud SDK in `package.json` and no
key field in `.env.example` — and adding one would be a change to this project's
terms, not a configuration. Every OCR provenance a result can carry is a locally
executed engine: `text_layer`, `tesseract`, `vlm`, `none`.

What the run-1 table got right, and what survives, is that **each boundary is one
file**. Two of the four swaps have since actually been made, which is the only
real evidence an interface is the right shape:

| Concern | Today | Swap point | Exercised? |
|---|---|---|---|
| OCR | `pdfjs-dist` text layer → vendored `tesseract.js`; or `vlm`, a local vision model | `src/ocr/types.ts` — implement `OcrAdapter`, register in `src/ocr/analyze.ts` | **yes** — `VlmOcrAdapter` was added in run 2 without touching `src/meta/config.ts` |
| LLM | `llama-server` over a local GGUF; Ollama; a fixture fallback | `src/llm/types.ts` — implement `LlmAdapter`, register in `src/llm/select.ts` | **yes** — `LlamaCppAdapter` was added the same way |
| Corpus | synthetic, plus XFUND-DE and OParl beside it | `manifest.<corpus>.json` plus its own labels, splits and seal | **yes** — the OParl arm is a second corpus, not a replacement |
| Labels | `synthetic`, `oparl-metadata` | `golden/labels*.jsonl` — `human` is human work, always; the generator refuses to overwrite a `human` row | partly — no `human` row exists yet |

### Using a GGUF you already have

`LLM_ADAPTER=llamacpp` points the pipeline at a running `llama-server` instead
of Ollama, so a GGUF already on disk is used where it lies rather than imported
into a second model store. Constrained decoding survives the swap: llama.cpp
compiles the same JSON schema to a grammar, which is what F5 spec rule 3 leans
on.

**The port is discovered, not configured.** `llama-server` binds a port chosen
at launch — Unsloth Studio picks a fresh one every restart — and the number
survives only in the log filename:

```
~/.unsloth/studio/logs/llama-server/llama-1785575040-port-15357-try0.log
```

So a base URL pinned in `.env` would be stale by the next restart, which is
exactly the failure that makes a working adapter look broken. `src/llm/llamacpp-discovery.ts`
reads that directory, sorts by the launch timestamp in the name, probes each
candidate for liveness, and falls back to llama.cpp's default port 8080. A
stale log for a server that has since exited is skipped by the probe rather
than trusted by its name.

Set `LLAMACPP_BASE_URL` to override the search entirely — it is read from the
environment and is deliberately not a preflight key, because an adapter that
finds its own endpoint is what keeps `src/meta/config.ts` closed to a backend
swap. The model name is never configured either: `/v1/models` is asked what is
loaded, so `provenance.model` on a result file is a fact rather than an
intention.

```
LLM_ADAPTER=llamacpp pnpm llm:probe      # one constrained round trip
pnpm demo:mini --adapter=llamacpp        # two documents, sandboxed
pnpm pipeline --adapter=llamacpp         # the whole corpus
```

`--adapter` overrides `LLM_ADAPTER` for one command, on `demo`, `demo:mini` and
`pipeline`. Unreachable is a normal outcome, as it is for Ollama: the run
continues on `FixtureAdapter` and every surface says extraction quality is
unmeasured.

**Mind the context window.** The run log prints it next to the model name. A
request longer than one slot is refused with `exceed_context_size_error` —
verified: llama-server does *not* silently truncate, so there is no risk of
fields extracted from half a document. At roughly 3.8 characters per token on
German administrative prose, a 4096-token slot holds about 15 000 characters,
or five typical pages. Restart the server with a larger `-c` if real documents
start getting refused; `pnpm queue` and the run summary both name them.

### When the model fails mid-run

One document that the model cannot be asked about — too long, a server
restarted, an out-of-memory — costs that document and not the run. No result
file is written for it, so `pnpm eval` counts it as `unprocessed` rather than
scoring a document nothing ever assessed.

**The adapter waits ten minutes for one answer** (`LLM_TIMEOUT_MS`,
`src/llm/types.ts`), the same ceiling a locally-served vision model gets for one
page. It was two minutes until the run below, and two minutes was not a comfort
setting but a measurement parameter: on run E it turned seven slow documents into
seven recall misses and put a figure about this machine's `llama-server` on a
page about whether the pipeline declines correctly. A local model under load is
slow, not absent, and the honest way to find out which is to wait.

That leniency needs a bound, or a server that has gone away would have every
remaining document wait out the full ceiling. After **three consecutive**
unreachable-model documents the run stops, names the documents it never
attempted, and says plainly that a metric computed now is not comparable to a
full run. `pnpm pipeline` exits non-zero when this happens. Thirty minutes is
the worst a dead server can cost, not the length of the corpus.

## Configuration

`pnpm run doctor` self-heals every field it can; `.env.example` documents each
one. Only `LLM_API_KEY` is a human's to provide, and its absence is reported
rather than papered over.

| Field | Default |
|---|---|
| `OCR_ADAPTER` | `local` — or `vlm` for the locally-served vision model |
| `LLM_ADAPTER` | `llamacpp` — or `ollama`, or `fixture`; the first two fall back to fixtures when nothing serves the model |
| `EXTRACTION_MODEL` | empty — resolve whichever model is loaded, and **raise** if there is more than one |
| `LLM_BASE_URL` | empty — the endpoint is discovered by matching the model id |
| `LLM_API_KEY` | `[HUMAN]`; a 401 halts the run naming the key and is never read as "no backend" |
| `OCR_VLM_TRANSPORT` | `openai` — or `ollama`; the two image shapes are not interchangeable |
| `OCR_VLM_BASE_URL` / `OCR_VLM_MODEL` | empty / empty |
| `OCR_VLM_API_KEY` | `[HUMAN]`, optional; falls back to `LLM_API_KEY` |
| `DATA_DIR` | `./data` |
| `GATE_THRESHOLD` | `0.85` |
| `GROUND_TRUTH_DIR` | `.` (the tree holding `manifest.json` and `golden/`) |
| `PIPELINE_CONCURRENCY` | `1` (fan-out width for the document loop; see [ADR-0006](docs/adr/ADR-0006-bounded-pipeline-concurrency-ships-at-width-1.md)) |

**Adapters bind by model id, never by port.** `unsloth run` adds a server rather
than replacing one, so two models are routinely loaded at once on
dynamically-assigned ports. `pnpm run doctor` prints every endpoint it probed,
what each reports, and which adapter bound to which — and resolution *raises*
rather than guessing when the answer is not unique.

Every constant that can move a gate decision lives in `config/confidence.json`
with its reasoning next to it; the sweep's thresholds live in
`config/thresholds.json`.

## The seal

`golden/SEAL.md` guards the test split. `pnpm eval --split=test` refuses without
`--i-am-reading-the-seal` and increments a read counter when it is passed. The
counter exists so that someone reading a metric months later can tell how many
times the test split influenced a decision. It currently reads `test_reads: 0`.

## The operator console

`pnpm console` starts a local server at `http://127.0.0.1:4174` (override with
`--port=<n>` or `CONSOLE_PORT` — the one real knob) and serves a browser page
for corpus and ground-truth status, backend status, the dev-split metrics
table, the threshold sweep, the review queue, one document's whole derivation
trace, the eight `.env` fields, and a form that runs any allowlisted command
with its output streamed live.

**It is not the front door.** `pnpm demo` printing a number in a terminal is
still the first minute of this repo, which is why the console is absent from
the Quickstart above — it is a second door, not a replacement for the first.
*The console never computes a number; it renders one the existing modules
produced*, and every figure it shows carries the same synthetic-corpus banner
the CLI prints. Nothing here evaluates faster, differently, or more truthfully
than `pnpm eval` and `pnpm pipeline` already do on their own.

**Loopback only, by construction.** The server binds the literal address
`127.0.0.1` — not `localhost`, not `0.0.0.0`, not `::1` — and refuses to start
on anything else. That bind address *is* the security model: there is no
authentication, no CSRF token, and no Origin or Host check anywhere in the
console. Do not put it behind a tunnel or a reverse proxy; the moment a
request can arrive from off this machine, nothing here is safe to expose.

**Zero dependencies.** The server is built from `node:http`, `node:fs`,
`node:path` and `node:child_process` plus one hand-written HTML/CSS/JS page
under `src/console/public/` — no bundler, no build step, no CDN script tag.
Adding it was one line in `package.json` (the `console` script) and nothing
new in `node_modules`.

**Commands are an allowlist, never a string.** The run form offers 14 named
commands with typed, server-constructed arguments; nothing the browser sends
is ever concatenated into a shell string, and only one command runs at a time.

**What it deliberately does not do:** no file upload, no drag-and-drop, no
"try it with your own PDF", no styling beyond the prototype's CSS. That is a
deliberate fence: an upload demo would serve the wrong audience, cost more
than the entire measurement layer, and actively weaken the artefact by making
it look like a toy — and it stays that way on purpose. A
single blended confidence score stays out too: the console shows the three
signals exactly as separably as the CLI does, never combined into one tuned
number. And **A-03** (processing real post to grow the corpus) is out — every
action here runs against the synthetic corpus, and the console offers no path
to feed it anything else.

### The corpus panel

The first card on the page is corpus and ground truth, not backend status —
every number below it is downstream of what `manifest.json` and
`golden/labels.jsonl` say. It states the one rule that matters most: set
`"provenance": "human"` in `manifest.json` before the first real document URL
goes in, because `golden/labels.jsonl` legitimately still reads `synthetic`
through the whole of curating, fetching and the first labelling pass, and
cannot carry that flag itself (post-run item P2).

**Regeneration is gated, never overridable from here.** `GET /api/corpus`
runs the real `assertManifestReplaceable`/`assertLabelsReplaceable` guards
server-side and reports back only their `reason` and `detail` fields — never
`message`, which is the one field carrying the `--overwrite-human-*` flag
text. Those two flags are never rendered as a control anywhere in this
console: not a checkbox, not behind an "advanced" section, not behind a
confirm. When either artefact is human-provenance or unreadable, **Regenerate
corpus** disables itself before it can be clicked, the reason is shown
inline, and the same disabling reaches the "Run a command" panel further
down the page — `generate:corpus` and `demo` (which also regenerates the
corpus) grey out there too, driven by the identical server response, so
there is no second door to the same mistake. Forcing the call anyway (a raw
`curl` against `POST /api/run`) still reaches the real guard unmediated and
gets its real refusal message back; this console adds no server-side
pre-refusal of its own, on purpose, so the two can never say something
different.

`fetch:corpus`, `assign:splits` and `validate:golden` are not gated — none of
them can overwrite a human artefact — and `reset` keeps its own typed
`--yes` confirmation. Every one of the five actions streams its process
output verbatim into the panel's own log, refusals included: a `pnpm reset`
run without `--yes`, or `generate:corpus` forced against a human corpus,
shows the CLI's exact stderr lines, not a paraphrase of them.

### The seal in the console

The test split has no shortcut here. The command runner refuses `--split=test`
before spawning anything, and the metrics and threshold-sweep views refuse any
split but `dev` before reading a file — there is no split control in the run
form at all. The sealed split lives on its own page, `/seal`, linked once
below every card and nowhere inside one. Reading it takes three deliberate
acts: navigate to that page, type `--i-am-reading-the-seal` exactly into the
field (a near-miss leaves the button disabled), and click the button — and the
server re-checks the exact string itself, because the disabled button is UX,
not the boundary. A read increments the same `test_reads` counter
`pnpm eval --split=test` increments, logged with `surface: console` so it
stays distinguishable from a CLI read in `golden/SEAL.md`'s history. It cannot
be undone, the confirmation field clears after every read so a second read
needs a second deliberate type, and past five reads the page says plainly what
that many reads does to a number.

## Where to read next

- `golden/CONVENTIONS.md` — the labelling rules, executable as `src/golden/match.ts`
- `src/golden/validity.ts` — per corpus per field, whether the ground truth measures
  the quantity the pipeline extracts, and why
- `docs/BENCHMARKS.md` — the external corpora: provenance, licences and digests
