import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, isAbsolute, join, relative } from 'node:path';
import { errLine, installStreamGuards, outLine, parseArgs } from '../src/meta/cli.ts';
import { CORPORA, corpusPaths, dataPaths, repoPaths, resolveConfig } from '../src/meta/config.ts';
import { repoRoot } from '../src/meta/env.ts';

/**
 * `pnpm reset` — F9 spec rule 2.
 *
 * Refuses without `--yes`, and deletes nothing when it refuses. With the flag it
 * removes `$DATA_DIR` and leaves `golden/` and `prompts/` untouched — the
 * corpus and the results are regenerable, the ground truth and the prompts are
 * not.
 */

installStreamGuards();

const args = parseArgs();
const config = resolveConfig();

if (args.flags.yes !== true) {
  errLine(`refusing to delete ${config.dataDir} without --yes.`);
  errLine('nothing has been deleted. Run `pnpm reset --yes` if you meant it.');
  errLine('golden/ and prompts/ are never touched by reset, with or without the flag.');
  process.exit(1);
}

/**
 * Containment, before anything is deleted.
 *
 * `DATA_DIR` is read from the environment and then from `.env`, and
 * `resolveDataDir` resolves a relative value against the repo root — so
 * `DATA_DIR=.` resolves to the repo root itself, `..` to its parent and `/` to
 * the filesystem root. `rmSync(…, { recursive: true, force: true })` on any of
 * those takes `golden/labels.jsonl`, `golden/SEAL.md` and `.git` with it, and
 * the labels are the one artefact in this repo that cannot be regenerated. The
 * refusal printed above — "golden/ and prompts/ are never touched by reset" —
 * has to be true, so assert it rather than claim it.
 *
 * Same shape as `assertUnderFixtureRoot` in `vitest.global-setup.ts`, which
 * guards the suite's disposable tree for exactly this reason.
 */
const withinRepo = relative(repoRoot, config.dataDir);
if (withinRepo === '' || withinRepo.startsWith('..') || isAbsolute(withinRepo)) {
  errLine(`refusing to delete ${config.dataDir}.`);
  errLine(`DATA_DIR must resolve to a directory strictly inside ${repoRoot}.`);
  errLine('nothing has been deleted.');
  process.exit(1);
}

for (const precious of ['golden', 'prompts', '.git'] as const) {
  if (existsSync(join(config.dataDir, precious))) {
    errLine(`refusing to delete ${config.dataDir}: it contains ${precious}/.`);
    errLine('that is a checkout, not a data directory. Nothing has been deleted.');
    process.exit(1);
  }
}

/**
 * Two things under `$DATA_DIR` that are **not** cheaply regenerable — R8.
 *
 * `reset`'s whole premise is "the corpus and the results are regenerable". That
 * was true when everything under `$DATA_DIR` came from `pnpm generate:corpus`.
 * Run 2 put two things there that do not:
 *
 * - `benchmarks/` — a 264 MB third-party archive. Regenerating it means
 *   downloading it again, which needs a network this repo is otherwise careful
 *   not to require.
 * - `cache/ocr-vlm/` — the vision model's OCR output. Regenerating it means
 *   **loading a multi-gigabyte model again**, which is the single most expensive
 *   operation in this project and may not even be possible if the model is not
 *   currently served. R9a's whole structure exists to load it exactly once.
 *
 * This was found the way these things usually are: `pnpm smoke` runs
 * `pnpm reset --yes` from a clean state, and took both of them out mid-run.
 *
 * V2 adds a third: `runs/` holds the experiment records — the OParl pass with
 * `kommunale_vorlage` disabled — and rebuilding one needs a **live LLM backend**,
 * which may simply not be up. `run-numbers.json` reads the newest of them, so
 * deleting the directory would let a later `pnpm readme:numbers` blank a figure
 * the README states.
 *
 * Run 3 adds a fourth, and it is the one that had already gone wrong: the
 * **fetched OParl documents and their results**. `pnpm smoke` reset them away,
 * `pnpm demo` rebuilds only the synthetic corpus, and the next `pnpm eval --all`
 * printed `0.000` for a corpus that was merely absent. Re-fetching needs four
 * municipal endpoints to answer, and R3 already recorded that Köln, Bonn and
 * Düsseldorf did not — a corpus acquired from third parties on a day they
 * happened to respond is not regenerable in any sense this script may assume.
 *
 * That one cannot be a directory: `corpus/` and `results/` hold the synthetic
 * documents too, and those must stay regenerable. It is preserved per **file**,
 * by doc id, from `manifest.oparl.json` — see `fetchedDocIds`.
 *
 * They are preserved by default and removed only with `--all`, which says what
 * it costs before doing it.
 */
const PRESERVED = [
  { path: 'benchmarks', why: 'a 264 MB third-party archive — re-fetching needs the network' },
  { path: join('cache', 'ocr-vlm'), why: 'the vision-model OCR pass — regenerating it reloads the model' },
  { path: 'runs', why: 'experiment run records — rebuilding one needs a live LLM backend' },
] as const;

/**
 * **Derived** records under `results/` that are not per-document results — A3.3.
 *
 * The same class of mistake as the fetched-corpus one above, one layer out, and
 * it had already cost a run. `results/` holds one file per document, all of them
 * regenerable by `pnpm demo` — and, beside them, the XFUND-DE OCR A/B record,
 * which is not. Writing it means scoring 199 pages of a 264 MB archive; the
 * archive itself is preserved two entries up, so `reset` was keeping the
 * expensive input and deleting the expensive output.
 *
 * `pnpm smoke` starts with `pnpm reset --yes`, and `run-numbers.json` pins
 * README § 1 to this file. So the gate the README requires destroyed the record
 * the README states, and A2.6a's first `pnpm readme:numbers` duly produced
 * `"ocr": {}` — which would have deleted the strongest evidence in the repo.
 * That was worked around by hand, once, by re-running `pnpm eval:ocr` between
 * the two commands. A gate that needs a manual step to not destroy a published
 * figure is the defect, not the manual step.
 *
 * Preserved by **name**, from `dataPaths`, rather than by a pattern over
 * `results/`: a pattern would be a second, weaker copy of what the layout module
 * already states, and `eval-*.json` run records in the same directory *are*
 * regenerable and must keep being cleared.
 */
const PRESERVED_RESULT_FILES = [
  {
    file: basename(dataPaths(config).ocrBenchmark),
    why: 'the XFUND-DE OCR A/B record — rewriting it re-scores 199 pages of a 264 MB archive',
  },
] as const;

/**
 * Doc ids of every corpus fetched from a third party — run 3.
 *
 * Read from the corpus's own manifest rather than matched on a filename prefix:
 * a prefix rule would be a second, weaker copy of what the manifest already
 * states, and it would silently stop working the day a corpus is added whose
 * ids do not start with its name.
 *
 * An unreadable or absent manifest yields the empty set, which preserves
 * nothing — the correct failure direction here is to behave exactly as reset did
 * before, not to refuse to clear a directory because a file could not be parsed.
 */
function fetchedDocIds(): Set<string> {
  const ids = new Set<string>();
  for (const corpus of CORPORA) {
    if (corpus === 'synthetic') continue;
    const path = corpusPaths(corpus).manifest;
    if (!existsSync(path)) continue;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as { documents?: { doc_id?: unknown }[] };
      for (const row of parsed.documents ?? []) {
        if (typeof row.doc_id === 'string') ids.add(row.doc_id);
      }
    } catch {
      // Deliberately silent: see the note above about the failure direction.
    }
  }
  return ids;
}

/** True for `corpus/<id>.pdf` or `results/<id>.json` of a fetched document. */
function belongsToFetchedCorpus(fileName: string, ids: ReadonlySet<string>): boolean {
  return ids.has(fileName.replace(/\.(pdf|json)$/, ''));
}

const resetAll = args.flags.all === true;

if (!existsSync(config.dataDir)) {
  outLine(`${config.dataDir} does not exist — nothing to reset`);
} else if (resetAll) {
  rmSync(config.dataDir, { recursive: true, force: true });
  outLine(`deleted ${config.dataDir} (--all: including the expensive artefacts below)`);
  for (const { path, why } of PRESERVED) outLine(`  also deleted ${path}/ — ${why}`);
  for (const { file, why } of PRESERVED_RESULT_FILES) outLine(`  also deleted results/${file} — ${why}`);
} else {
  // Delete each child except the preserved ones, rather than the directory
  // itself: a whole-tree `rmSync` followed by restoring copies would mean
  // holding 264 MB somewhere while it happened.
  const preserved = new Set(PRESERVED.map((entry) => entry.path));
  const preservedResults = new Set(PRESERVED_RESULT_FILES.map((entry) => entry.file));
  const fetched = fetchedDocIds();
  let keptFiles = 0;
  for (const entry of readdirSync(config.dataDir)) {
    if (preserved.has(entry)) continue;
    if (entry === 'cache') {
      const cacheDir = join(config.dataDir, 'cache');
      for (const inner of readdirSync(cacheDir)) {
        if (preserved.has(join('cache', inner))) continue;
        rmSync(join(cacheDir, inner), { recursive: true, force: true });
      }
      continue;
    }
    // The two shared directories: cleared file by file, because the synthetic
    // half is regenerable and the fetched half is not. `results/` is walked
    // whether or not a fetched corpus exists — A3.3's derived record lives
    // there and has nothing to do with a manifest.
    if (entry === 'corpus' || entry === 'results') {
      const dir = join(config.dataDir, entry);
      for (const file of readdirSync(dir)) {
        if (belongsToFetchedCorpus(file, fetched)) {
          keptFiles += 1;
          continue;
        }
        if (entry === 'results' && preservedResults.has(file)) continue;
        rmSync(join(dir, file), { recursive: true, force: true });
      }
      continue;
    }
    rmSync(join(config.dataDir, entry), { recursive: true, force: true });
  }
  outLine(`reset ${config.dataDir}`);
  for (const { path, why } of PRESERVED) {
    if (existsSync(join(config.dataDir, path))) outLine(`  kept ${path}/ — ${why}`);
  }
  if (keptFiles > 0) {
    outLine(
      `  kept ${keptFiles} file(s) in corpus/ and results/ — documents fetched from third-party ` +
        'endpoints that may not answer again',
    );
  }
  for (const { file, why } of PRESERVED_RESULT_FILES) {
    if (existsSync(join(config.dataDir, 'results', file))) outLine(`  kept results/${file} — ${why}`);
  }
  outLine('  pass --all to delete those too');
}

outLine(`kept ${repoPaths.goldenDir}`);
outLine(`kept ${repoPaths.prompts}`);
