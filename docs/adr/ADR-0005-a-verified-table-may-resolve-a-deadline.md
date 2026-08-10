# ADR-0005: A machine-verified curated table earns the same trust as the registry

- **Status:** accepted
- **Date:** 2026-08-02
- **Scope:** repo:bescheid-bench

## Context

`src/rules/land.ts` resolves a Bundesland through four methods: `registry`
(the twelve-row table in `authorities.ts`), `explicit_land` (one of the
sixteen official Land names, matched verbatim), `city` and `plz` (the
hand-curated `CITY_TO_LAND` / `QUALIFIED_ENTRIES` / `PLZ_PREFIX_TO_LAND`
tables). Decision **D11** records that the third and fourth tables were
curated from domain knowledge rather than verified, because run 1 had no
network by design. AMT-51 (finding N2) closed the resulting auto-approval exposure by adding a hard
`land_source_verified` check that fails unconditionally for `city` and `plz`
— safe, and also inert: an inferred Land could no longer reach `auto` at any
threshold, on any document, ever, which emptied the sweep columns for exactly
the ~11,000-Gemeinde, ~500-Finanzamt world ADR-0001 built this cascade to
handle.

AMT-68 did what D11 deferred: fetched two independent, licensed, public
datasets — GeoNames' German postal export and OpenPLZ's official
AGS-derived Gemeinde list — vendored them gzipped into `vendor/land-truth/`,
and wrote `src/rules/land-truth.ts` / `land-truth.test.ts` to check every
surviving row of the three tables against them, offline, forever. The check
found the exposure was real: two `CITY_TO_LAND` entries (`schwerin`,
`eisenach`) each collide with a second, genuinely tiny Gemeinde of the same
name in a different Land, and four `PLZ_PREFIX_TO_LAND` prefixes (`06`, `12`,
`48`, `55`) straddle a border by a real, independently-verifiable cluster of
places — Kyffhäuserkreis, the BER airport site, Grafschaft Bentheim,
Mainz-Kostheim/-Kastel. All six are gone from the tables now; the run log
carries the row-by-row record.

The question this ADR answers: once a table is machine-verified, does a
resolution through it deserve the same trust `land_source_verified` already
gives `registry` and `explicit_land`?

## Decision

**Yes, conditionally.** `LandOutcome` gains a `source` field —
`'registry' | 'official_name' | 'verified_table' | 'curated'` — and
`land_source_verified` (`checks.ts`) passes for everything except `curated`.
A `city`/`plz` resolution is `verified_table` when the matched row is not in
the new `UNVERIFIED_ENTRIES` set, and `curated` when it is.

What "verified" means, precisely: the matched key was checked, by a test that
runs on every `pnpm test`, against the vendored bytes of two independent
public datasets, and neither contradicts it. That is a stronger claim than
`explicit_land` gets to make (a name-verbatim match needs no external source)
and a materially different one than `registry` (a table this project curates
and can correct directly) — but it is a *continuously re-checked* claim in a
way neither of those needs to be, which is what earns it the same trust
rather than a lesser one. The reversal condition is built into the
architecture, not a promise: if a future re-fetch of `vendor/land-truth/`
ever makes `land-truth.test.ts` fail for a row, that row is wrong *before*
anyone edits `land.ts` — the failing test is the finding, exactly as it was
for `schwerin` and `eisenach` this time. Fixing it (correct, delete, or move
to `UNVERIFIED_ENTRIES`) is what turns the row back to `curated` or removes it
outright; nothing about `checks.ts` needs to change for that to work.

`UNVERIFIED_ENTRIES` is the honest residue: two `QUALIFIED_ENTRIES` keys
(`landkreis harburg`, `hamburg-harburg`) name a Landkreis and a Stadtteil, not
a Gemeinde in its own right, so the official municipality list has no row to
check them against. They keep resolving a Land through `lookupCity` exactly as
before — that arithmetic was never in question — and they keep failing
`land_source_verified`, exactly as every `city`/`plz` resolution did before
this ADR. Nothing about their behaviour changed; only the vocabulary for
*why* did.

## Consequences

- **Positive.** Documents whose Land comes from a verified `city`/`plz` row
  now reach `auto` at the same thresholds a registry hit or an `explicit_land`
  match does, instead of capping at `hard_failure_ceiling` (0.30)
  unconditionally. Measured directly: `Finanzamt Hamburg-Nord` and a
  postcode-only resolution to Hamburg both move from `rules: 0.30,
  needs_review-everywhere` to `rules: 1.00, auto through 0.95` — see
  `plausibility.test.ts` and the recorded sweep diff.
- **Positive.** The verification is the mechanism that found the two wrong
  `CITY_TO_LAND` rows and the four wrong `PLZ_PREFIX_TO_LAND` prefixes.
  Nothing about run 1's domain-knowledge curation was careless — a language
  model with no network access has no way to know that a tiny Gemeinde in
  Landkreis Dahme-Spreewald happens to share Schwerin's name — but the check
  built to verify the tables is also the check that will keep catching this
  class of error on every future re-fetch, not only this one.
- **Negative / trade-off.** `land_source_verified` now depends on
  `vendor/land-truth/` being present and byte-identical to what
  `land-truth.test.ts` expects. The two files are checked into git
  (~470 KB gzipped combined — smaller than `vendor/tessdata/deu.traineddata.gz`
  already is), so a clean clone is unaffected; only `pnpm fetch:land-truth`
  itself needs network, and it is not part of `pnpm test`, `pnpm demo` or
  `pnpm doctor`.
- **Negative / trade-off, not claimed away.** The vendored datasets are
  themselves third-party. GeoNames is community/OSM-derived and carries real
  noise — "Großkunden" (large-customer) postal codes that describe a mailing
  address, not postal-district geography, filtered out in
  `land-truth.ts` by a documented, narrow rule (a German company name is
  legally required to carry its Rechtsform) rather than trusted wholesale. Two
  non-corporate outliers that filter missed were checked individually, live,
  and cited in the module comment. OpenPLZ is Destatis-derived and did not
  show the same noise, but "machine-verified" here means "checked against
  these two public datasets," not "certified against German administrative
  law." Neither dataset's own correctness is re-verified by anything in this
  repo — that risk is now smaller and named, not zero.
- **Negative / trade-off.** `PLZ_PREFIX_TO_LAND` has no `curated` residue:
  every straddling prefix AMT-68 found was deleted outright rather than
  carved into `UNVERIFIED_ENTRIES`, because a prefix either lies wholly in one
  Land or it does not — there is no district/Stadtteil-shaped middle case for
  a postcode the way there is for a place name. `CITY_TO_LAND` and
  `QUALIFIED_ENTRIES` do have one, and `UNVERIFIED_ENTRIES` is where it lives.
- **Rejected — trust a `city`/`plz` resolution as soon as the corresponding
  table exists, without a machine check.** That is what run 1 already did,
  and it is the exposure N2/AMT-51 measured: a curation error becomes a
  confident wrong Frist that passes the gate. The whole point of this ADR is
  that trust has to be earned by a re-checkable claim, not merely a written
  one.
- **Rejected — keep every `city`/`plz` resolution capped at
  `hard_failure_ceiling`, permanently.** Safe, and it is what AMT-51 already
  shipped; leaving it in place forever means the sweep never measures the
  ~11,000-Gemeinde world ADR-0001 exists to reach. Verifying the tables was
  always D11's stated follow-up, not a permanent state.
- **Rejected — require both vendored sources to agree before trusting a
  `city`/`plz` row.** Tried, and reverted once real data showed why: GeoNames'
  free-text place-name column is far too sparse for well-known cities (a
  Kreisfreie Stadt's postal rows are mostly institutional/company entries, not
  the bare city name repeated), so requiring its agreement would have
  under-verified `Halle (Saale)`, `Halle (Westf.)` and `Offenbach am Main` —
  three real, OpenPLZ-confirmed entries — for a data-sparsity reason
  unrelated to whether the entry is actually right. OpenPLZ alone is the
  authority for the two name tables, exactly as the AMT-68 plan specified;
  GeoNames corroborates where it has data and is reported, not gated, where
  it does not.
