# Labelling conventions — `golden/labels.jsonl`

The rules a labeller follows, and the rules the evaluator compares by. They are
the same rules: the prose here is executable as `src/golden/match.ts`, and
`src/golden/match.test.ts` fails if the two disagree.

> **Run 1's labels are `provenance: synthetic`.** The generator wrote both the
> document and its label, so the truth is known by construction. Nobody read a
> real document to produce them, and no number derived from them says anything
> about a real corpus. Human labels arrive with the post-run labelling pass, and
> the agent may never write one (run-1 decision 11).

## Field: `issuing_authority`

**Label rule.** Record the authority exactly as the letterhead prints it,
**including any department suffix**. `Finanzamt Köln-Süd - Abteilung Grundsteuer`
is the answer; `Finanzamt Köln-Süd` is a different, less complete one.

**Match rule.** Whitespace- and case-insensitive, with dash variants normalised
and any line wrap collapsed. `finanzamt   köln-süd – abteilung grundsteuer`
matches the label above; `Finanzamt Köln-Nord` does not.

*Why keep the department:* the department is what routes the response. Dropping
it makes the field look easier to extract than it is, and hides a real
difference between two notices from the same Finanzamt.

## Field: `aktenzeichen`

**Label rule.** Record it **verbatim**, spaces and all. Real notices print the
same reference with slashes, with hyphens, or with spaces; the label preserves
whichever the document used.

**Match rule.** **Exact string comparison.** No trimming, no whitespace
collapsing, no separator normalisation.

*Why exact:* the canonical OCR failure on this field is a letter `O` read where
a digit `0` belongs. Any normalisation generous enough to make `143 271 50815`
equal `143/271/50815` is generous enough to start hiding that, and catching it is
the entire point of the format check in `src/rules/format.ts`.

## Field: `bescheid_date`

**Label rule.** The **Bescheiddatum is the date adjacent to the letterhead** —
the date the authority issued the notice. A notice may carry a second date
labelled `Fällig am`, a payment due date. That is never the Bescheiddatum, and it
is not labelled at all in run 1.

**Match rule.** Exact ISO `YYYY-MM-DD`. A value that is not a valid date does not
match anything; it is rejected rather than coerced. `10.03.2025` is not a match
for `2025-03-10` — normalisation to ISO happens during extraction, before the
comparison, so a value that reaches the comparator unnormalised is a defect.

*Why it matters:* the Bescheiddatum starts the statutory clock. Using the payment
date instead moves the deadline by weeks, and it moves it in the direction that
makes a missed Frist look like a met one.

## Derived: `expected_deadline`

Not extracted — **derived by rule** from `bescheid_date`, the DocType and the
issuing authority's Bundesland. Compared exactly, like the date it comes from.
See `src/rules/` for the statutory chain and `pnpm explain <doc-id>` for a
document's numbered derivation.

The Bundesland comes from a cascade in `src/rules/land.ts`, in descending order
of trust: the authority registry, then a Bundesland named next to the letterhead,
then the place inside the authority's own name, then a postcode next to the
letterhead. The first answer wins outright; the rest must agree with each other.
`pnpm explain` prints which one answered, so a reader can see the provenance of
the one input they cannot check by eye.

Where the statutory branch is genuinely ambiguous — most often because the
Bundesland cannot be determined at all, or because two of those methods point at
different Länder — the correct answer is `status: unresolved` and no date.
Nothing adjudicates between two candidate Länder: a tiebreak would be a guess,
and a guessed deadline that passes the gate is the single failure mode this
project exists to prevent.

**Labelling `expected_deadline` is the slow, error-prone part.** The three
fields are a read: minutes per document. The deadline is a computation: the statutory service fiction (four days from 2025-01-01, three before — see ADR-0003), a working-day shift against that Bundesland's
holiday calendar, and a one-month period, done by hand and checked against the
statute. Doing both passes at once means discovering the cost at document 30
instead of document 1.

So labelling is a **two-pass** process. Pass one records the three fields for
every document. Pass two computes `expected_deadline` for each — and where it
has not been done yet, the row carries `deadline_unlabelled: true` instead of a
date, so `pnpm validate:golden` and the three field metrics work from pass one
alone. See *Field values that are absent* below for exactly what the marker
means and does not mean.

`deadline_unlabelled` is a labelling-order affordance, not a permanent
exemption: a complete corpus still needs every `expected_deadline`, and
`src/rules/deadline-accuracy.test.ts` still grades the engine against every
value that has been labelled. The marker may appear only on a `human` row —
the synthetic generator always knows the deadline it wrote, so a `synthetic`
row may never carry it — and only where there is a deadline to eventually
label at all (`doctype` other than `unknown`, and not paired with a date,
which would be a contradiction).

## Field values that are absent

`fields` is `null` **only** where there is nothing to label at all: the
adversarial files carry `doctype: unknown` and have no Aktenzeichen, no
authority and no date to record. Every `grundsteuer_messbetrag` and
`kommunal_gebuehren` row must carry all three field values; `pnpm
validate:golden` enforces this.

`expected_deadline: null` means one of two different things, and they are not
interchangeable:

| State | `expected_deadline` | Means | Scoring |
|---|---|---|---|
| not applicable | `null`, `doctype: unknown` | there is no deadline to label | a predicted deadline is a **false positive** |
| not labelled yet | `null` + `deadline_unlabelled: true` | the truth is unknown | the document is **excluded** from the deadline column |

Writing a bare `null` to mean "not labelled yet" is exactly the mistake the
marker exists to prevent: every derived deadline for that row would score as a
false positive against a truth nobody has recorded, in `pnpm eval` and in the
sweep's `wrong deadlines passed` column alike.

## Splits

A document's split comes from `sha256(doc_id)` read as a big-endian integer
`mod 100` — below 60 `dev`, else `test` — and is assigned **before any label
exists**, so no document can be moved to flatter ground once its number is known.

**Derived tiers inherit their parent's bucket.** A degraded document is the same
notice as its clean parent, badly scanned. Hashing its own id would scatter
near-duplicates across both splits, which is precisely the leak the split
mechanism exists to prevent, so `splitKeyFor()` strips the tier suffix and hashes
the document *family*. Still pure, still reproducible.

## `source_url`

Three forms are read by `pnpm fetch:corpus`:

| Form | Example | Used by |
|---|---|---|
| `https://` | `https://example.invalid/bescheid.pdf` | a real corpus |
| absolute `file://` | `file:///srv/corpus/doc.pdf` | a corpus outside the repo |
| repo-relative `file:` | `file:data/source/syn-1-000.pdf` | the synthetic generator |

The synthetic generator writes the relative form deliberately: `manifest.json`
and `golden/labels.jsonl` are tracked ground truth, and ground truth that embeds
one machine's absolute paths is not reproducible ground truth.

## Regeneration guard

`pnpm generate:corpus` and `pnpm demo` rewrite this file, `manifest.json` and
`golden/SEAL.md` on every run. That is correct while every row is machine-written
and wrong the moment one is not, so the generator audits the file before it
writes anything at all:

| What it finds on disk | What happens |
|---|---|
| every row `provenance: synthetic` | regenerates, as before |
| no file at all | regenerates — a clean clone has nothing to protect |
| any row `provenance: human` | refuses with `LabelsNotSynthetic`, naming the line |
| any row it cannot parse, or a provenance it does not recognise | refuses the same way |

The audit fails closed on purpose. A file caught mid-hand-edit cannot be shown to
be safe to destroy, and "I could not read it" is not evidence that it was
machine-written. Nothing is written when it refuses — not the manifest, not the
seal, not a single PDF — so the refusal costs a rerun and never a re-labelling.

`--overwrite-human-labels` is the way past it, and it is a deliberate act:
`pnpm generate:corpus --overwrite-human-labels` replaces the human rows with
generated ones. Copy them somewhere else first.

`pnpm test` never reaches this file at all. The suite generates its own corpus
and its own ground truth under `test-fixtures/`, pointed there by
`$GROUND_TRUTH_DIR`, so a suite run leaves the labels byte-identical.

### The corpus states its provenance too

This file is not the first thing a person's time goes into — `manifest.json` is.
So `manifest.json` carries its own `provenance`, `synthetic` or `human`, and the
generator runs the identical audit against it before it touches anything:

| What it finds on disk | What happens |
|---|---|
| `"provenance": "synthetic"` | regenerates, as before |
| no file at all | regenerates — a clean clone has nothing to protect |
| `"provenance": "human"` | refuses with `ManifestNotSynthetic` |
| no provenance stated, or invalid JSON | refuses the same way |

**Write `"provenance": "human"` into the manifest as you curate it, before the
first URL** — not afterwards. The labels audit above cannot cover this: through
curating and fetching, and through the whole first pass of labelling, the labels
file legitimately still says `synthetic` or does not exist, and a guard reading
only it regenerates over the document list without a word. The two flags are
separate on purpose (`--overwrite-human-corpus` for this one), because
authorising the loss of labels is not authorising the loss of the corpus.

A manifest that states no provenance is refused rather than assumed replaceable.
If you are looking at that refusal on a genuinely generated corpus — an older
checkout, say — add `"provenance": "synthetic"` to the file and carry on.

## The seal

`golden/SEAL.md` records the SHA-256 of the concatenated, sorted test-split label
lines and a read counter. `pnpm eval --split=test` refuses to run without
`--i-am-reading-the-seal`, and increments the counter when it is passed.

The counter is the point. It exists so that a person reading a metric months
later can tell how many times the test split influenced a decision. Re-sealing
after regenerating the corpus **carries the counter forward** — it is never reset
to zero by tooling, only by a human who knows why.
