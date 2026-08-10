import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Manifest } from '../corpus/manifest.ts';
import { dataPaths, resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { LocalOcrAdapter, adapterVersion, sha256Of } from './local.ts';
import { OcrResultSchema, type OcrAdapter, type OcrResult } from './types.ts';
import { LazyVlmAdapter } from './vlm.ts';

/**
 * Adapter selection and the OCR cache — F3 spec rule 3.
 *
 * The cache is keyed by the document's SHA-256, not by its id: a document whose
 * bytes changed is a different document, and serving its stale text would make
 * every number downstream quietly wrong.
 */

type OcrAdapterFactory = (config: ResolvedConfig) => OcrAdapter;

/**
 * The one place that knows OCR adapter names. Adding a backend means
 * implementing `OcrAdapter` in a new file and adding one entry here —
 * `src/meta/config.ts` does not change. An unrecognised `OCR_ADAPTER` value
 * falls back to `local` rather than failing, because a typo in `.env` must not
 * stop an unattended run.
 *
 * Both entries are **locally-executed** engines and must stay that way — run-2
 * locked decision 9. A hosted OCR service behind this interface would be
 * invisible from every call site, which is exactly why the rule is stated at the
 * registry rather than left to whoever adds the next line.
 */
const OCR_ADAPTERS: Record<string, OcrAdapterFactory> = {
  local: (config) => new LocalOcrAdapter(config.repoRoot, config.pipelineConcurrency),
  vlm: (config) => new LazyVlmAdapter(config),
};

export function selectOcrAdapter(config: ResolvedConfig = resolveConfig()): OcrAdapter {
  const factory = OCR_ADAPTERS[config.ocrAdapter] ?? OCR_ADAPTERS.local!;
  return factory(config);
}

/** Which cache namespace an adapter's results live in — R9a.T4. */
export function cacheDirFor(config: ResolvedConfig, adapter = 'local'): string {
  return adapter === 'vlm' ? dataPaths(config).cacheOcrVlm : dataPaths(config).cacheOcr;
}

export function cachePathFor(config: ResolvedConfig, docId: string, adapter = 'local'): string {
  return join(cacheDirFor(config, adapter), `${docId}.json`);
}

export function readCachedOcr(
  config: ResolvedConfig,
  docId: string,
  expectedSha: string,
  adapter = 'local',
): OcrResult | null {
  const path = cachePathFor(config, docId, adapter);
  if (!existsSync(path)) return null;
  const parsed = OcrResultSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed.success) return null;
  if (parsed.data.sha256 !== expectedSha) return null;

  // The local adapter's configuration is a pure function of constants in this
  // repo, so a changed one is a cache miss and the check costs nothing. The
  // condition reads the *record*, not the lookup name, so a wrapper adapter
  // (the suite's call-counting stub, a future recorder) still gets the check its
  // underlying engine deserves.
  //
  // The vision adapter has no equivalent: its version encodes the model id,
  // which is only knowable by asking a live endpoint — and R9b must read this
  // cache with the vision model unloaded, which is the whole reason phase A
  // exists. Freshness there is the document's bytes and the namespace, with the
  // model that produced each entry recorded inside the file. Swapping vision
  // models means clearing `cache/ocr-vlm/`; that is a real sharp edge, named
  // here rather than papered over.
  if (parsed.data.adapter === 'local' && parsed.data.adapter_version !== adapterVersion()) {
    return null;
  }
  return parsed.data;
}

export function writeCachedOcr(
  config: ResolvedConfig,
  result: OcrResult,
  /** The namespace to write into. Defaults to the engine that produced the result. */
  namespace = result.adapter,
): void {
  mkdirSync(cacheDirFor(config, namespace), { recursive: true });
  writeFileSync(
    cachePathFor(config, result.doc_id, namespace),
    JSON.stringify(result, null, 2) + '\n',
    'utf8',
  );
}

export function documentPath(config: ResolvedConfig, docId: string): string {
  return join(dataPaths(config).corpus, `${docId}.pdf`);
}

export interface AnalyzeOptions {
  config?: ResolvedConfig;
  manifest?: Manifest;
  adapter?: OcrAdapter;
  /** Skip the cache entirely. */
  fresh?: boolean;
  /**
   * Read this file instead of `$DATA_DIR/corpus/<docId>.pdf` — R9a.T4.
   *
   * The benchmark pages are JPEGs under `$DATA_DIR/benchmarks/`, and they are
   * not corpus documents: they have no manifest row, no label and no split. They
   * do go through the same adapters, cache and result shape, which is the point —
   * a benchmark scored by a second code path would not be scoring this pipeline.
   */
  path?: string;
}

export interface AnalyzeOutcome {
  result: OcrResult;
  cacheHit: boolean;
}

/**
 * Analyse one document, consulting the cache first. A cache hit makes no adapter
 * call at all — that is what F3 acceptance criterion 2 asserts.
 */
export async function analyzeDocument(
  docId: string,
  options: AnalyzeOptions = {},
): Promise<AnalyzeOutcome> {
  const config = options.config ?? resolveConfig();
  const path = options.path ?? documentPath(config, docId);
  const bytes = existsSync(path) ? new Uint8Array(readFileSync(path)) : new Uint8Array(0);
  const digest = sha256Of(bytes);

  // Resolved before the cache is consulted, because *which* cache is the
  // adapter's own namespace — the two engines' answers to the same document must
  // not overwrite each other (R9a.T4).
  const adapter = options.adapter ?? selectOcrAdapter(config);

  if (options.fresh !== true) {
    const cached = readCachedOcr(config, docId, digest, adapter.name);
    if (cached !== null) return { result: cached, cacheHit: true };
  }

  const result = await adapter.analyze(path, docId);
  // Written into the namespace it will be *looked up* in. A wrapper adapter
  // reports its own name while returning an inner engine's result, and reading
  // the namespace off one and writing it off the other is how a cache comes to
  // never hit.
  writeCachedOcr(config, result, adapter.name);
  return { result, cacheHit: false };
}
