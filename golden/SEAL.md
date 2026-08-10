# SEAL — the test split of `golden/labels.jsonl`

sealed_at: 2026-08-04T15:03:08.976Z
test_split_sha256: 9684ea8bed20ca638538828baf528800c2bc2192203b60225f442df842b7f12c
test_split_documents: 18
provenance: synthetic
test_reads: 0

## What this file is for

The test split exists to be read **once**, by a human, after a decision has
already been made on the dev split. `pnpm eval --split=test` refuses to run
without `--i-am-reading-the-seal`, and increments the counter above when
the flag is passed.

The counter is the mechanism. A number computed from a split that has been read
twenty times is a number that has been tuned against, whatever the intention was.
Tooling only ever increases the counter — re-sealing after the corpus is
regenerated carries it forward. Resetting it is a human act, and one that should
be explained in the commit that does it.

The digest above covers the test-split label lines, sorted by `doc_id` and
newline-joined. If it changes, the ground truth changed, and every number
previously computed against it is stale.

## Read history

_The test split has not been opened._
