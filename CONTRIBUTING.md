# Contributing

## The one rule that matters

Nobody adds a ground-truth label for a document they did not generate.
Synthetic labels are fine — the generator that wrote the document also
writes its label, so the truth is known by construction. A hand-written
label for a real document is not, ever. See `golden/CONVENTIONS.md` for the
labelling rules this applies to.

The test split is sealed. `pnpm eval --split=test` refuses to run without
`--i-am-reading-the-seal`, and increments a permanent, append-only counter
in `golden/SEAL.md` when it is passed anyway. It exists to be opened once,
by a human, after a decision is already made on the dev split — reading it
during development, out of curiosity, or to compare a change's effect,
defeats the entire reason it is separate from `dev`. If you're not certain
you should read it, you shouldn't yet.

## Sign-off (DCO)

Commits use the Developer Certificate of Origin instead of a CLA. Sign every
commit:

```
git commit -s -m "..."
```

This adds a `Signed-off-by:` trailer certifying you wrote the change or
otherwise have the right to submit it under this project's licence
(Apache License 2.0 — see LICENSE). Unsigned commits will not be merged.

## Running it

```
pnpm install
pnpm run doctor              # self-heals .env, prints resolved backends
LLM_ADAPTER=fixture pnpm test   # full suite, fully offline
pnpm demo                    # generates the corpus, runs the pipeline, prints metrics
pnpm eval --split=dev        # the per-field precision/recall table
```

`pnpm run doctor` is invoked with `run` because `doctor` is a reserved pnpm
subcommand; every other script runs as `pnpm <command>`.

`LLM_ADAPTER=fixture` runs the suite and demo against recorded model
responses, with no network and no local model server required — this is
the only way CI (`.github/workflows/eval.yml`) runs, and the fastest way to
verify a change locally. Dropping the fixture adapter needs a local model
server (`llamacpp` or `ollama`); see `.env.example` and README § Quickstart.

## Before opening a PR

- `pnpm typecheck && pnpm lint && LLM_ADAPTER=fixture pnpm test && LLM_ADAPTER=fixture pnpm smoke`
  all clean.
- If you touched a rule under `src/rules/`, it has a colocated test.
- If you touched a prompt, you added a new `prompts/<name>.v<N>.md` file —
  prompts are never edited in place, so every past result stays reproducible
  against the prompt version it recorded.
- Never `pnpm eval --split=test` — see "The one rule that matters" above.
