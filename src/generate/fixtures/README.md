# Hand-written rubric fixtures

Three drafts, written by a person, not by a model. They exist so `src/eval/rubric.ts`
can be shown to **fail** as well as pass — a rubric whose checks have never been
observed failing is indistinguishable from a rubric that always returns a full
count.

| File | What it is | Expected |
|---|---|---|
| `draft-complete.json` | A draft that names the authority, the deadline and the right remedy, and asserts nothing | all four checks met |
| `draft-without-deadline.json` | The same draft with the one sentence carrying the deadline removed from `draft_reply`, and nothing else changed | `deadline_named` unmet, the other three met |
| `draft-wrong-remedy.json` | The same draft with `Einspruch` replaced by `Widerspruch` in the `summary` only, and nothing else changed | `remedy_matches_rule` unmet, the other three met |

Each failing fixture is deliberately a minimal edit of `draft-complete.json`. If
one differed in several ways at once, a failing check would not be evidence that
the edit is what caused it.

Two deliberate asymmetries, and they point in opposite directions because the
two checks read different surfaces:

- `draft-without-deadline.json` still carries `28.05.2025` in its `summary` and
  in an action item. It fails anyway, because `deadline_named` reads
  `draft_reply` alone — a deadline that reached the summary but not the email the
  client actually receives has not been communicated to anybody.
- `draft-wrong-remedy.json` leaves `draft_reply` correct and edits the `summary`
  alone. It fails anyway, because `remedy_matches_rule` reads all three surfaces
  — and this fixture is the shape of a real one: `syn-1-014` under `generate.v1`
  said `Einspruch` in its draft and `Widerspruch einlegen` in the summary, and a
  draft-only check would have called it correct. Its `rule_applied` is the AO
  branch, so `Einspruch` is what the statute gives.

Unlike `src/llm/fixtures/` — recorded model answers, git-ignored — these are
committed: they are part of the test, not a cache.
