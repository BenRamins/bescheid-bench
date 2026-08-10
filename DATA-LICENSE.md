# Data licence

This covers the corpus and label data this repository produces and commits
— not the third-party sources it reads (see NOTICE for those).

## Synthetic corpus and its labels

Everything under the `synthetic` provenance — the generated documents
themselves (regenerated on demand by `pnpm demo`/`pnpm generate:corpus`,
not committed as PDFs) and their ground truth
(`golden/labels.jsonl`, `golden/splits.json`, `golden/SEAL.md`,
`manifest.json` rows with a `file:` source) — is:

**Licence**: CC BY 4.0 (Creative Commons Attribution 4.0 International)
**Attribution**: Amr Bennis

A discussion of why this corpus is synthetic in the first place — a
commissioned search found no publicly downloadable or request-gated
dataset of real German administrative notices with field-level ground
truth — is preserved in this project's git history; the verdict was NONE
FOUND, ~80% confidence, ~65% even as an unreleased-but-described corpus.

## OParl-derived labels

The `oparl-metadata` provenance rows (`golden/labels.oparl.jsonl`,
`golden/splits.oparl.json`, `golden/SEAL.oparl.md`, `manifest.oparl.json`)
are not labelled by this project at all — every field is read verbatim from
each municipality's own OParl database (`Paper.reference`, `Paper.date`,
the `Body`'s `name`; see BENCHMARKS.md § OParl "Ground truth, mechanically").
That means these rows inherit each contributing municipality's own
open-data terms, not a licence this project asserts:

- Gemeinde Aarbergen (Hessen)
- Gemeinde Aldenhoven (Nordrhein-Westfalen)
- Gemeinde Hürtgenwald (Nordrhein-Westfalen)

(Gemeinde Kall, Nordrhein-Westfalen, was queried but contributed no
documents to the corpus that shipped — see NOTICE.)

No repository document names a specific licence for any of these three
municipalities' data. See NOTICE for each municipality's own OParl endpoint,
which is where its open-data terms are actually published; this project
does not restate or reinterpret them.

## What is never included

No real document — synthetic or third-party — is redistributed as a file
in this repository. Only hashes, URLs, and the derived label/split/seal
metadata above are committed. See NOTICE for the third-party sources this
repository reads (XFUND-DE, OParl, GeoNames, OpenPLZ, Tesseract) and their
own licences.
