import { resolve } from 'node:path';
import {
  PREFLIGHT_DEFAULTS,
  readEnvFile,
  repoRoot,
  resolveDataDir,
  resolvePreflight,
} from './env.ts';

/**
 * Both are the raw `.env` value, unvalidated: `src/ocr/analyze.ts` and
 * `src/llm/select.ts` each own a registry of the names they recognise and
 * fall back to a default for anything else. A new adapter is added there, not
 * here — this file never reopens for a swap. See README § Local now, Azure
 * later.
 */
export type OcrAdapterName = string;
export type LlmAdapterName = string;

export interface ResolvedConfig {
  ocrAdapter: OcrAdapterName;
  llmAdapter: LlmAdapterName;
  /** The extraction model id. Empty means "resolve the only model loaded" — R0. */
  extractionModel: string;
  /** Optional pin; `src/llm/resolve.ts` discovers the endpoint when empty. */
  llmBaseUrl: string;
  /** Only a human holds this. Empty is a reported state, never an invented value. */
  llmApiKey: string;
  /** `ollama` or `openai` — the transport page images travel on. */
  ocrVlmTransport: string;
  ocrVlmBaseUrl: string;
  ocrVlmModel: string;
  /** Falls back to `llmApiKey` when unset. */
  ocrVlmApiKey: string;
  /** Absolute path. */
  dataDir: string;
  /** Absolute path to the tree holding `manifest.json` and `golden/` — see `repoPaths`. */
  groundTruthDir: string;
  gateThreshold: number;
  /** Fan-out width for the document loops in `src/extract/batch.ts` and `src/corpus/fetch.ts` — AMT-65. */
  pipelineConcurrency: number;
  repoRoot: string;
}

function asThreshold(value: string): number {
  const n = Number.parseFloat(value);
  if (!Number.isFinite(n) || n < 0 || n > 1) {
    return Number.parseFloat(PREFLIGHT_DEFAULTS.GATE_THRESHOLD);
  }
  return n;
}

/** A typo or an absurd value must not try to spin up hundreds of tesseract workers. */
const MAX_PIPELINE_CONCURRENCY = 64;

function asConcurrency(value: string): number {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n) || n < 1 || n > MAX_PIPELINE_CONCURRENCY) {
    return Number.parseInt(PREFLIGHT_DEFAULTS.PIPELINE_CONCURRENCY, 10);
  }
  return n;
}

export function resolveConfig(
  fileValues: Record<string, string> = readEnvFile(),
  processEnv: NodeJS.ProcessEnv = process.env,
): ResolvedConfig {
  const values = resolvePreflight(fileValues, processEnv);
  return {
    ocrAdapter: values.OCR_ADAPTER,
    llmAdapter: values.LLM_ADAPTER,
    extractionModel: values.EXTRACTION_MODEL,
    llmBaseUrl: values.LLM_BASE_URL,
    llmApiKey: values.LLM_API_KEY,
    ocrVlmTransport: values.OCR_VLM_TRANSPORT,
    ocrVlmBaseUrl: values.OCR_VLM_BASE_URL,
    ocrVlmModel: values.OCR_VLM_MODEL,
    // One key on this host serves both Studio ports; naming the fallback here
    // keeps every call site from re-deciding it.
    ocrVlmApiKey: values.OCR_VLM_API_KEY === '' ? values.LLM_API_KEY : values.OCR_VLM_API_KEY,
    dataDir: resolveDataDir(values.DATA_DIR),
    groundTruthDir: resolveDataDir(values.GROUND_TRUTH_DIR),
    gateThreshold: asThreshold(values.GATE_THRESHOLD),
    pipelineConcurrency: asConcurrency(values.PIPELINE_CONCURRENCY),
    repoRoot,
  };
}

/**
 * `$GROUND_TRUTH_DIR`, resolved on every access rather than once at import.
 *
 * That is the whole mechanism behind `repoPaths` below: a process which sets the
 * variable after these modules are loaded — `vitest.global-setup.ts` does — still
 * gets redirected. An import-time constant could not be redirected at all, which
 * is how `pnpm test` came to read the evaluated ground truth in the first place.
 */
function groundTruthDir(): string {
  return resolveDataDir(resolvePreflight().GROUND_TRUTH_DIR);
}

/** Canonical sub-paths of `$DATA_DIR`, so no module invents its own layout. */
export function dataPaths(config: ResolvedConfig) {
  return {
    root: config.dataDir,
    corpus: resolve(config.dataDir, 'corpus'),
    cacheOcr: resolve(config.dataDir, 'cache', 'ocr'),
    /**
     * The vision engine's own cache namespace — R9a.T4.
     *
     * Separate because the two engines answer the same question differently and
     * both answers have to survive: R9b scores them against each other, and a
     * shared namespace would mean whichever ran last silently replaced the other.
     * It is also what lets phase B read the vision output with the vision model
     * unloaded — reloading a 35B model to recover a cache entry is the most
     * expensive avoidable mistake in this run.
     */
    cacheOcrVlm: resolve(config.dataDir, 'cache', 'ocr-vlm'),
    results: resolve(config.dataDir, 'results'),
    /**
     * The XFUND-DE OCR A/B record — A3.3.
     *
     * A **derived** artefact that lives among the per-document results but is
     * not one of them: `pnpm eval:ocr` scores 199 pages of a 264 MB archive to
     * write it, and `run-numbers.json` reads it to pin README § 1 — the
     * strongest evidence in this repo. `pnpm reset --yes` cleared `results/`
     * wholesale, so the required smoke gate destroyed the record the README
     * depends on, and A2.6a's `readme:numbers` produced `"ocr": {}` because of
     * it.
     *
     * Named here rather than in `src/eval/ocr-benchmark.ts` so `scripts/reset.ts`
     * can preserve it by name without importing the scoring module — which
     * would pull tesseract and the benchmark reader into a script whose whole
     * job is to delete files. This module already owns the rule that no module
     * invents its own layout; this is that rule applied to a file rather than a
     * directory.
     */
    ocrBenchmark: resolve(config.dataDir, 'results', 'ocr-benchmark-xfund-de.json'),
    /**
     * Result sets from a run that is **not** the pipeline's own — V2.T1.
     *
     * Deliberately outside `results/`: `readAllResults` reads that directory
     * flat, and an experiment's output landing there would silently become "the"
     * result for every metric in the repo. Each run gets `runs/<run_id>/`, its
     * own `run.json` naming what was varied, and one file per document.
     */
    runs: resolve(config.dataDir, 'runs'),
    logs: resolve(config.dataDir, 'logs'),
  };
}

/**
 * Repo-relative paths that are tracked in git rather than living in `$DATA_DIR`.
 *
 * The first five are the ground truth, and tools *write* them: the generator
 * rewrites the manifest, the labels and the seal, and `assign:splits` rewrites
 * the splits. They follow `$GROUND_TRUTH_DIR` and are resolved at call time, so
 * `pnpm test` can point them at a disposable tree (R4) and never overwrite the
 * corpus being evaluated.
 *
 * The last three are hand-tracked *inputs*. Nothing writes them, so redirecting
 * them would only hide a missing file — they stay pinned to the repo root.
 */
export const repoPaths = {
  get manifest(): string {
    return resolve(groundTruthDir(), 'manifest.json');
  },
  get goldenDir(): string {
    return resolve(groundTruthDir(), 'golden');
  },
  get labels(): string {
    return resolve(groundTruthDir(), 'golden', 'labels.jsonl');
  },
  get splits(): string {
    return resolve(groundTruthDir(), 'golden', 'splits.json');
  },
  get seal(): string {
    return resolve(groundTruthDir(), 'golden', 'SEAL.md');
  },
  conventions: resolve(repoRoot, 'golden', 'CONVENTIONS.md'),
  prompts: resolve(repoRoot, 'prompts'),
  config: resolve(repoRoot, 'config'),
} as const;

/**
 * The corpora this repo evaluates, each with its own ground truth — R3.
 *
 * `synthetic` is the original and keeps the original filenames, so nothing that
 * predates R3 moves. `oparl` is a second, entirely separate corpus of real
 * municipal documents: its own manifest, its own labels, its own split
 * assignment and **its own seal**. Locked decision 2 requires the second test
 * half to be sealed on the same rule as the first, and locked decision 4
 * requires the synthetic corpus to stay — real corpora are added *beside* it,
 * never instead of it.
 *
 * Separate files rather than a corpus column in one file, for a reason that is
 * about safety rather than tidiness: `assertLabelsReplaceable` refuses to
 * overwrite ground truth it did not generate, and the synthetic generator
 * rewrites its labels on every run. One shared file would mean the generator
 * either destroys the OParl rows or refuses to run at all.
 */
export const CORPORA = ['synthetic', 'oparl'] as const;
export type CorpusName = (typeof CORPORA)[number];

export function isCorpusName(value: string): value is CorpusName {
  return (CORPORA as readonly string[]).includes(value);
}

export interface CorpusPaths {
  readonly manifest: string;
  readonly labels: string;
  readonly splits: string;
  readonly seal: string;
}

/** Ground-truth paths for one corpus. Follows `$GROUND_TRUTH_DIR`, like `repoPaths`. */
export function corpusPaths(corpus: CorpusName = 'synthetic'): CorpusPaths {
  if (corpus === 'synthetic') {
    return {
      manifest: repoPaths.manifest,
      labels: repoPaths.labels,
      splits: repoPaths.splits,
      seal: repoPaths.seal,
    };
  }
  const root = groundTruthDir();
  return {
    manifest: resolve(root, `manifest.${corpus}.json`),
    labels: resolve(root, 'golden', `labels.${corpus}.jsonl`),
    splits: resolve(root, 'golden', `splits.${corpus}.json`),
    seal: resolve(root, 'golden', `SEAL.${corpus}.md`),
  };
}
