import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { dataPaths, resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { digestOf, SourceUnreachableError } from './fetch.ts';
import { readZip } from './zip.ts';

/**
 * XFUND-DE — real scanned German documents with third-party ground truth, R2.
 *
 * Every number this repo has printed so far was measured on a corpus it wrote
 * itself. That measures the harness, which was the honest thing to do while
 * there was nothing else, but it means `bescheid_date` precision 1.000 is close
 * to a string surviving a round trip through a PDF. XFUND is the cheapest way
 * out of that: real scans, and annotations produced by people with no
 * connection to this project or to the model being scored. Nobody here labels
 * anything, which is locked decision 1 and is not negotiable.
 *
 * What XFUND is *not* is a corpus of Verwaltungsakte. It is forms — the German
 * subset of a multilingual form-understanding benchmark — so it can say how well
 * an OCR engine reads real German document scans and nothing at all about
 * whether the deadline engine is right. That boundary is the reason this arm is
 * reported as its own row and never merged into a synthetic figure (run-2 locked
 * decision 6).
 *
 * The archives are large (274 MB for the German subset) and live under
 * `$DATA_DIR`, which is git-ignored. Only hashes and URLs are committed.
 */

export const XFUND_RELEASE_TAG = 'v1.0';
const XFUND_BASE = `https://github.com/doc-analysis/XFUND/releases/download/${XFUND_RELEASE_TAG}`;

export interface BenchmarkAsset {
  readonly name: string;
  readonly url: string;
  /**
   * Filled in on first download and committed afterwards. `null` means "not
   * pinned yet" and is honest: a hash invented before the bytes were seen would
   * be a claim about a file nobody had read.
   */
  readonly sha256: string | null;
}

export interface BenchmarkSet {
  readonly id: string;
  readonly title: string;
  readonly assets: readonly BenchmarkAsset[];
}

/**
 * The pinned hashes.
 *
 * Computed from the first verified download of the `v1.0` release on
 * 2026-08-03 and committed here. Every later fetch is checked against them, so
 * a re-tagged release or a substituted asset is a named failure rather than a
 * quietly different benchmark. A digest is only ever written here after the
 * bytes have been read — `null` is the honest value before that, and the fetcher
 * prints what it got so a human can pin it.
 */
export const XFUND_DE: BenchmarkSet = {
  id: 'xfund-de',
  title: 'XFUND v1.0, German subset — real scanned forms with published annotations',
  assets: [
    {
      name: 'de.val.json',
      url: `${XFUND_BASE}/de.val.json`,
      sha256: 'c51f7b1de2622ec404ac46a457bcf3dad57894df45962b3a2b23608a66c9f230',
    },
    {
      name: 'de.val.zip',
      url: `${XFUND_BASE}/de.val.zip`,
      sha256: '13dd9929bf6854a4c6a97889c277358b803609043a1e35335a8e2a1ac3f3eccc',
    },
    {
      name: 'de.train.json',
      url: `${XFUND_BASE}/de.train.json`,
      sha256: '717dda97362375d7b35ced724e33d3c7116fa2ac246efd15e6dc97aa4c69a4cf',
    },
    {
      name: 'de.train.zip',
      url: `${XFUND_BASE}/de.train.zip`,
      sha256: '94919f646e42c861e28c640e3a5f0e8be83e127243f31c2cacf40804155647a9',
    },
  ],
};

export const BENCHMARK_SETS: Record<string, BenchmarkSet> = { 'xfund-de': XFUND_DE };

/**
 * Where the archive is written: `$DATA_DIR/benchmarks/<set>/`, as R2.T1 specifies.
 */
export function benchmarkWriteDir(set: string, config: ResolvedConfig = resolveConfig()): string {
  return join(dataPaths(config).root, 'benchmarks', set);
}

/**
 * Where the archive is *read* from, which is not always the same place.
 *
 * `pnpm test` redirects `$DATA_DIR` to a disposable `test-fixtures/` tree, and it
 * does that for a specific reason: the corpus under evaluation must never be a
 * test input, because the suite regenerates what it finds there. A published
 * third-party benchmark is the opposite kind of thing — read-only, 274 MB, and
 * nothing in this repo ever writes into it — so redirecting it would only mean
 * the suite could never see it, and the archive-dependent tests would skip
 * forever while appearing to be covered.
 *
 * So: the configured location first, then the repo's own `data/benchmarks/`.
 * Reads only. `fetchBenchmark` writes to the configured location and nowhere
 * else, so this can never cause the suite to fetch, overwrite or delete
 * anything.
 */
export function benchmarkDir(set: string, config: ResolvedConfig = resolveConfig()): string {
  const configured = benchmarkWriteDir(set, config);
  if (existsSync(configured)) return configured;
  const inRepo = join(config.repoRoot, 'data', 'benchmarks', set);
  return existsSync(inRepo) ? inRepo : configured;
}

/** Where the extracted page images land, one per XFUND document. */
export function benchmarkImageDir(set: string, config: ResolvedConfig = resolveConfig()): string {
  return join(benchmarkDir(set, config), 'images');
}

/** The lockfile written beside the archives, so a second run can verify without re-hashing 274 MB. */
export function benchmarkLockPath(set: string, config: ResolvedConfig = resolveConfig()): string {
  return join(benchmarkDir(set, config), 'assets.lock.json');
}

const LockSchema = z.object({
  set: z.string(),
  release: z.string(),
  fetched_at: z.string(),
  assets: z.array(z.object({ name: z.string(), sha256: z.string(), bytes: z.number() })),
});
export type BenchmarkLock = z.infer<typeof LockSchema>;

export function readBenchmarkLock(
  set: string,
  config: ResolvedConfig = resolveConfig(),
): BenchmarkLock | null {
  const path = benchmarkLockPath(set, config);
  if (!existsSync(path)) return null;
  const parsed = LockSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  return parsed.success ? parsed.data : null;
}

/** True when the archive is present and its recorded hashes still match the pins. */
export function benchmarkIsCached(set: string, config: ResolvedConfig = resolveConfig()): boolean {
  const lock = readBenchmarkLock(set, config);
  if (lock === null) return false;
  const definition = BENCHMARK_SETS[set];
  if (definition === undefined) return false;
  for (const asset of definition.assets) {
    const recorded = lock.assets.find((a) => a.name === asset.name);
    if (recorded === undefined) return false;
    if (asset.sha256 !== null && recorded.sha256 !== asset.sha256) return false;
    if (!existsSync(join(benchmarkDir(set, config), asset.name))) return false;
  }
  return true;
}

export class BenchmarkHashMismatch extends Error {
  override readonly name = 'BenchmarkHashMismatch';

  constructor(
    readonly asset: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`${asset}: expected sha256 ${expected} but the fetched bytes hash to ${actual}`);
  }
}

export interface FetchBenchmarkLine {
  readonly asset: string;
  readonly outcome: 'cached' | 'fetched';
  readonly sha256: string;
  readonly bytes: number;
}

/**
 * `pnpm fetch:benchmark --set=xfund-de`.
 *
 * Idempotent by design: R9a.T1 and R2.T1 both need the archive, in different
 * phases of the run, and reloading a 35B vision model to recover from a
 * redundant download would be the most expensive avoidable mistake available.
 */
export async function fetchBenchmark(
  set: string,
  config: ResolvedConfig = resolveConfig(),
  onLine?: (line: FetchBenchmarkLine) => void,
): Promise<FetchBenchmarkLine[]> {
  const definition = BENCHMARK_SETS[set];
  if (definition === undefined) {
    throw new SourceUnreachableError(set, `unknown benchmark set (have ${Object.keys(BENCHMARK_SETS).join(', ')})`);
  }

  const dir = benchmarkWriteDir(set, config);
  mkdirSync(dir, { recursive: true });

  const lines: FetchBenchmarkLine[] = [];
  for (const asset of definition.assets) {
    const target = join(dir, asset.name);

    if (existsSync(target)) {
      const digest = digestOf(new Uint8Array(readFileSync(target)));
      if (asset.sha256 === null || digest === asset.sha256) {
        const line: FetchBenchmarkLine = {
          asset: asset.name,
          outcome: 'cached',
          sha256: digest,
          bytes: readFileSync(target).byteLength,
        };
        lines.push(line);
        onLine?.(line);
        continue;
      }
    }

    const bytes = await fetchBenchmarkAsset(asset);
    const digest = digestOf(bytes);
    if (asset.sha256 !== null && digest !== asset.sha256) {
      throw new BenchmarkHashMismatch(asset.name, asset.sha256, digest);
    }
    writeFileSync(target, bytes);
    const line: FetchBenchmarkLine = {
      asset: asset.name,
      outcome: 'fetched',
      sha256: digest,
      bytes: bytes.byteLength,
    };
    lines.push(line);
    onLine?.(line);
  }

  writeFileSync(
    benchmarkLockPath(set, config),
    JSON.stringify(
      {
        set,
        release: XFUND_RELEASE_TAG,
        fetched_at: new Date().toISOString(),
        assets: lines.map((l) => ({ name: l.asset, sha256: l.sha256, bytes: l.bytes })),
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );

  return lines;
}

/**
 * XFUND's image archives are 200 MB, well past `MAX_DOCUMENT_BYTES`.
 *
 * That cap exists because a *corpus document* is a handful of pages and an
 * unbounded stream would otherwise be buffered whole; a published benchmark
 * archive of a known size from a known release is a different thing, so it gets
 * its own bound rather than an exemption. GitHub's release CDN also redirects,
 * which `fetchHttpCapped` refuses on purpose — a corpus `source_url` must be
 * final — so this follows one redirect *within* the download host and no more.
 */
const MAX_BENCHMARK_BYTES = 512 * 1024 * 1024;

async function fetchBenchmarkAsset(asset: BenchmarkAsset): Promise<Uint8Array> {
  let url = asset.url;
  for (let hop = 0; hop < 4; hop++) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') {
      throw new SourceUnreachableError(asset.name, `${url} is not an https URL`);
    }
    const response = await fetch(parsed, {
      signal: AbortSignal.timeout(15 * 60_000),
      redirect: 'manual',
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (location === null) {
        throw new SourceUnreachableError(asset.name, `${url} redirected without a location`);
      }
      url = new URL(location, url).toString();
      continue;
    }
    if (!response.ok) {
      throw new SourceUnreachableError(asset.name, `${url} returned HTTP ${response.status}`);
    }
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > MAX_BENCHMARK_BYTES) {
      throw new SourceUnreachableError(
        asset.name,
        `${url} declares ${declared} bytes, over the ${MAX_BENCHMARK_BYTES}-byte benchmark limit`,
      );
    }
    return new Uint8Array(await response.arrayBuffer());
  }
  throw new SourceUnreachableError(asset.name, `${asset.url} redirected more than four times`);
}

/* ── XFUND annotations ─────────────────────────────────────────────────── */

const XfundWordSchema = z.object({ text: z.string(), box: z.array(z.number()).optional() });
const XfundRegionSchema = z.object({
  id: z.number().optional(),
  text: z.string(),
  box: z.array(z.number()).optional(),
  label: z.string().optional(),
  words: z.array(XfundWordSchema).optional(),
});
const XfundDocumentSchema = z.object({
  id: z.string(),
  uid: z.string().optional(),
  document: z.array(XfundRegionSchema),
  img: z.object({ fname: z.string(), width: z.number(), height: z.number() }),
});
const XfundFileSchema = z.object({
  lang: z.string().optional(),
  version: z.string().optional(),
  documents: z.array(XfundDocumentSchema),
});

export interface BenchmarkPage {
  readonly id: string;
  /** The image file name inside the archive. */
  readonly image: string;
  /** Which XFUND split it came from, kept so the report can name it. */
  readonly source: 'val' | 'train';
  /**
   * The annotators' text for every region, in reading order as published.
   *
   * This is the ground truth an OCR engine is scored against, and it is theirs,
   * not ours. It is joined with newlines because that is the closest thing to
   * "what the page says" that the annotation supports — XFUND does not publish a
   * full-page transcription, only per-region text.
   */
  readonly text: string;
  readonly regions: number;
}

/** Read the published annotations for one split. */
export function readXfundSplit(
  split: 'val' | 'train',
  config: ResolvedConfig = resolveConfig(),
): BenchmarkPage[] {
  const path = join(benchmarkDir('xfund-de', config), `de.${split}.json`);
  if (!existsSync(path)) return [];
  const parsed = XfundFileSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed.success) return [];

  return parsed.data.documents.map((document) => ({
    id: document.id,
    image: document.img.fname,
    source: split,
    text: document.document
      .map((region) => region.text.trim())
      .filter((text) => text !== '')
      .join('\n'),
    regions: document.document.length,
  }));
}

/** Every annotated page across both splits, val first so a partial fetch still scores something. */
export function readXfundPages(config: ResolvedConfig = resolveConfig()): BenchmarkPage[] {
  return [...readXfundSplit('val', config), ...readXfundSplit('train', config)];
}

/**
 * Unpack the image archives once, so the OCR pass reads ordinary files.
 *
 * Inflating a 200 MB zip per document would dominate the measurement, and the
 * VLM arm has to read the same bytes as the tesseract arm — the comparison is
 * meaningless if one engine sees a re-encoded copy.
 */
export function extractBenchmarkImages(config: ResolvedConfig = resolveConfig()): number {
  const dir = benchmarkDir('xfund-de', config);
  const imageDir = join(dir, 'images');
  mkdirSync(imageDir, { recursive: true });

  let written = 0;
  for (const split of ['val', 'train'] as const) {
    const archive = join(dir, `de.${split}.zip`);
    if (!existsSync(archive)) continue;
    const entries = readZip(new Uint8Array(readFileSync(archive)), (name) =>
      /\.(jpe?g|png)$/i.test(name),
    );
    for (const entry of entries) {
      const target = join(imageDir, entry.name.split('/').pop()!);
      if (existsSync(target)) continue;
      writeFileSync(target, entry.bytes);
      written++;
    }
  }
  return written;
}

export function benchmarkImagePath(
  image: string,
  config: ResolvedConfig = resolveConfig(),
): string {
  return join(benchmarkImageDir('xfund-de', config), image);
}

/** Pages whose image is actually on disk — the honest n for any figure computed here. */
export function availableXfundPages(config: ResolvedConfig = resolveConfig()): BenchmarkPage[] {
  const imageDir = benchmarkImageDir('xfund-de', config);
  if (!existsSync(imageDir)) return [];
  const present = new Set(readdirSync(imageDir));
  return readXfundPages(config).filter((page) => present.has(page.image));
}
