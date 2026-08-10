# Benchmarks

External corpora this repo **reads** and never redistributes. Only URLs and
SHA-256 digests are committed; the documents themselves land under `$DATA_DIR`,
which is git-ignored.

Fetch with:

```
pnpm fetch:benchmark --set=xfund-de
```

Idempotent — a second run reports `cached` and makes no request. With the
archive absent the suite skips the benchmark tests by name rather than failing,
so `pnpm test` is green on a machine that has never downloaded anything.

---

## XFUND-DE

Real scanned German documents whose ground truth was annotated by a third party.
That is the whole point of including it: run 1's numbers were measured on a
corpus this repo wrote itself, so `bescheid_date` precision 1.000 was close to a
string surviving a round trip through a PDF. These annotations were produced by
people with no connection to this project or to the model being scored, which is
what makes them evidence.

| | |
|---|---|
| **Source** | <https://github.com/doc-analysis/XFUND> |
| **Release** | `v1.0`, published 2021-05-31 |
| **Subset** | German (`de`) — `val` and `train` |
| **n** | 199 annotated pages (50 val + 149 train) |
| **Licence** | CC BY-NC-SA 4.0 |
| **Fetched** | 2026-08-03 |

### Assets

| Asset | Size | SHA-256 |
|---|---|---|
| `de.val.json` | 0.9 MB | `c51f7b1de2622ec404ac46a457bcf3dad57894df45962b3a2b23608a66c9f230` |
| `de.val.zip` | 66.6 MB | `13dd9929bf6854a4c6a97889c277358b803609043a1e35335a8e2a1ac3f3eccc` |
| `de.train.json` | 2.6 MB | `717dda97362375d7b35ced724e33d3c7116fa2ac246efd15e6dc97aa4c69a4cf` |
| `de.train.zip` | 194.5 MB | `94919f646e42c861e28c640e3a5f0e8be83e127243f31c2cacf40804155647a9` |

### Citation

> Yiheng Xu, Tengchao Lv, Lei Cui, Guoxin Wang, Yijuan Lu, Dinei Florencio,
> Cha Zhang, Furu Wei. *XFUND: A Benchmark Dataset for Multilingual Visually
> Rich Form Understanding.* Findings of ACL 2022.

### What it can and cannot measure

**Can**: character-level OCR accuracy on real German document scans, for any
engine, against text this repo did not write.

**Cannot**: anything about the deadline engine, the DocType classifier, or the
three extracted fields. XFUND is *forms* — the German half of a multilingual
form-understanding benchmark — not Verwaltungsakte. There is no Bescheiddatum to
extract and no Rechtsbehelfsbelehrung to reason from.

The ground truth is also **per-region text, not a page transcription**: XFUND
publishes each annotated region's string, and this repo joins them in the
published order. A character-accuracy figure against that is a fair comparison
*between engines* — both are scored the same way against the same target — and
is not an absolute claim about how much of the page either engine read. Reading
material XFUND never annotated costs an engine nothing; reading annotated
material wrongly costs it everything.

Because of that boundary the XFUND row is reported on its own, under its own
provenance line, and is never merged into a figure with any other corpus
(run-2 locked decision 6).

### Non-commercial licence

CC BY-NC-SA 4.0. This repo is a measurement harness, not a product, and the
archive is neither redistributed nor committed. Anyone taking this further
commercially needs a different corpus.

---

## OParl — real German municipal documents

German municipalities publish council papers through the OParl API as structured
JSON **alongside** the PDF carrying the same values. The publisher's own database
is the ground truth, so nobody labels anything — which is what locked decision 1
requires.

| | |
|---|---|
| **Endpoint registry** | <https://dev.oparl.org/api/endpoints> |
| **Endpoints queried** | 4 — Aarbergen, Aldenhoven, Kall, Hürtgenwald |
| **Municipalities in the corpus** | 3 |
| **n** | 23 documents |
| **Provenance** | `oparl-metadata` — neither `synthetic` nor `human` |
| **Fetched** | 2026-08-03 |

Fetch with `pnpm fetch:oparl`. Documents land in `$DATA_DIR/corpus/`, which is
git-ignored; `manifest.oparl.json`, `golden/labels.oparl.jsonl`,
`golden/splits.oparl.json` and `golden/SEAL.oparl.md` are tracked. Re-running
fetches nothing new.

The endpoint list is **pinned in `src/corpus/oparl.ts`** rather than read live. A
corpus whose membership depends on a third-party index being reachable on the day
is not reproducible, and reproducibility is the only reason these numbers are
worth printing.

### Ground truth, mechanically

| pipeline field | OParl source |
|---|---|
| `aktenzeichen` | `Paper.reference` |
| `bescheid_date` | `Paper.date` |
| `issuing_authority` | the `Body`'s own `name` |

Verbatim in every case. No normalising, no repairing, no inference — a value the
publisher did not write is `null` and is counted as missing. That absence of
judgement is exactly what makes this not labelling.

### What it can and cannot measure

**Can**: whether the pipeline correctly *refuses* a real document outside its
domain. All 23 classify as `kommunale_vorlage`, all derive `unresolved`, all are
held with `doctype_out_of_domain`. This is the arm's real result.

**Cannot**: extraction quality, despite carrying three field values. Two of the
three OParl fields denote a **different concept** from the document's own field
of that name:

- `Paper.reference` is the Drucksache number. The page separately prints a field
  headed `Aktenzeichen:` carrying a different value.
- `Paper.date` is the committee meeting date. The page prints its drafting date.

So the per-field figures measure *agreement between a municipality's database and
the text of its own PDF* — a real quantity, and not extraction accuracy. They
must not be quoted as the latter. The R3 run record carries the evidence table.

### Licence

OParl data is published by German municipalities as open data under their own
terms. Only hashes, URLs and derived metadata are committed here; no document is
redistributed.
