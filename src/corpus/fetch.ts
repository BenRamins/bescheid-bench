import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataPaths, type ResolvedConfig } from '../meta/config.ts';
import { mapWithConcurrency } from '../meta/concurrency.ts';
import type { Manifest, ManifestRow } from './manifest.ts';

/**
 * `pnpm fetch:corpus` — F1 spec rule 2.
 *
 * Resolves every manifest row into `$DATA_DIR/corpus/`, verifies its SHA-256 and
 * prints one line per document plus an `N cached, M fetched` summary. A hash
 * mismatch exits non-zero naming the `doc_id`: a corpus that silently drifted is
 * worse than no corpus, because every number computed from it looks fine.
 */

export type FetchOutcome = 'cached' | 'fetched';

export interface FetchLine {
  docId: string;
  outcome: FetchOutcome;
  sha256: string;
}

export class HashMismatchError extends Error {
  constructor(
    readonly docId: string,
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`${docId}: expected sha256 ${expected} but the fetched bytes hash to ${actual}`);
    this.name = 'HashMismatchError';
  }
}

export class SourceUnreachableError extends Error {
  constructor(
    readonly docId: string,
    reason: string,
  ) {
    super(`${docId}: ${reason}`);
    this.name = 'SourceUnreachableError';
  }
}

export function digestOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * The largest document this harness will read. A Verwaltungsakt is a handful of
 * pages; 64 MB is generous by two orders of magnitude. The bound exists because
 * `Content-Length` is a claim, not a fact — a server can declare nothing and
 * stream forever, and `arrayBuffer()` would buffer all of it.
 */
export const MAX_DOCUMENT_BYTES = 64 * 1024 * 1024;

/** The one parse. Returns the URL when it is an http(s) URL, null otherwise. */
export function parseHttpUrl(url: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed : null;
}

/** Whether a URL addresses this machine, where there is no network path to sit on. */
function isLoopback(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

/** Read a response body, aborting the moment it exceeds the cap. `id` names the request in an error. */
export async function readCapped(
  response: Response,
  id: string,
  url: string,
): Promise<Uint8Array> {
  const body = response.body;
  if (body === null) return new Uint8Array();

  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_DOCUMENT_BYTES) {
        throw new SourceUnreachableError(
          id,
          `${url} sent more than ${MAX_DOCUMENT_BYTES} bytes; the download was abandoned`,
        );
      }
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

/**
 * The hash-pinned https-fetch discipline, shared by `readSource` below and
 * `scripts/fetch-land-truth.ts` (AMT-68) — the second caller, not yet the
 * third-consumer threshold, but the extraction comes out clean because both
 * callers want exactly this: a capped, redirect-refusing, timeout-bounded GET
 * named by `id` in every error rather than by the manifest row shape one of
 * them does not have.
 */
export async function fetchHttpCapped(url: string, id: string): Promise<Uint8Array> {
  // AMT-129: the scheme decision runs on the one parsed URL, not a string
  // prefix — `new URL` reads `HTTP://`, a missing slash, a backslash variant
  // and leading whitespace all as `http:`, and a string-prefix test does not.
  // Anything that is not http(s) once parsed is refused by name below.
  //
  // Plaintext http is refused to anything but loopback. Over http a network
  // attacker chooses the bytes; the SHA-256 check at the call site catches
  // substitution, but only after the request has been made and buffered.
  // Loopback stays allowed because nothing is on the path — that is a local
  // mirror or a test server, not an exposure.
  const parsed = parseHttpUrl(url);
  if (parsed === null) {
    throw new SourceUnreachableError(id, `${url} is not an http(s) URL`);
  }
  if (parsed.protocol === 'http:' && !isLoopback(parsed)) {
    throw new SourceUnreachableError(
      id,
      `${url}: plaintext http is only fetched from loopback. Use https:// for a remote source.`,
    );
  }

  let response: Response;
  try {
    // `redirect: 'manual'` on purpose. The default follows, so a URL can be
    // bounced to http://127.0.0.1:11434 (the Ollama endpoint), to a cloud
    // metadata address, or to any host on the developer's LAN — a curated
    // source would then be an SSRF primitive pointed at whatever the
    // operator's machine can reach. A source URL must be final.
    response = await fetch(parsed, { signal: AbortSignal.timeout(30_000), redirect: 'manual' });
  } catch (error) {
    throw new SourceUnreachableError(id, `${url} could not be reached: ${String(error)}`);
  }
  if (response.status >= 300 && response.status < 400) {
    throw new SourceUnreachableError(
      id,
      `${url} redirected to ${response.headers.get('location') ?? 'an undisclosed location'}; ` +
        'the URL must point at the document itself',
    );
  }
  if (!response.ok) {
    throw new SourceUnreachableError(id, `${url} returned HTTP ${response.status}`);
  }

  const declared = Number(response.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_DOCUMENT_BYTES) {
    throw new SourceUnreachableError(
      id,
      `${url} declares ${declared} bytes, over the ${MAX_DOCUMENT_BYTES}-byte limit`,
    );
  }
  return await readCapped(response, id, url);
}

/**
 * Read a `source_url`. Three forms are supported: `https://` for a real corpus,
 * absolute `file://`, and repo-relative `file:` — which is what the synthetic
 * generator writes so the tracked manifest stays portable across machines.
 */
export async function readSource(row: ManifestRow, config: ResolvedConfig): Promise<Uint8Array> {
  const url = row.source_url;

  if (parseHttpUrl(url) !== null) {
    return await fetchHttpCapped(url, row.doc_id);
  }

  const path = url.startsWith('file://')
    ? fileURLToPath(url)
    : url.startsWith('file:')
      ? resolveRepoRelative(url.slice('file:'.length), config)
      : resolveRepoRelative(url, config);

  if (!existsSync(path)) {
    throw new SourceUnreachableError(row.doc_id, `${url} does not exist at ${path}`);
  }
  return new Uint8Array(readFileSync(path));
}

function resolveRepoRelative(path: string, config: ResolvedConfig): string {
  return isAbsolute(path) ? path : resolve(config.repoRoot, path);
}

export interface FetchReport {
  lines: FetchLine[];
  cached: number;
  fetched: number;
}

/**
 * Resolve one row. A document already present with the right hash is `cached`
 * and is not read from its source at all — that is what makes a second run
 * report `0 fetched`.
 */
export async function fetchRow(row: ManifestRow, config: ResolvedConfig): Promise<FetchLine> {
  const target = join(dataPaths(config).corpus, `${row.doc_id}.pdf`);

  if (existsSync(target)) {
    const digest = digestOf(new Uint8Array(readFileSync(target)));
    if (digest === row.expected_sha256) {
      return { docId: row.doc_id, outcome: 'cached', sha256: digest };
    }
    // Present but wrong: the cached copy is not this document. Re-fetch rather
    // than trust it, and let the hash check below decide.
  }

  const bytes = await readSource(row, config);
  const digest = digestOf(bytes);
  if (digest !== row.expected_sha256) {
    throw new HashMismatchError(row.doc_id, row.expected_sha256, digest);
  }

  mkdirSync(dataPaths(config).corpus, { recursive: true });
  writeFileSync(target, bytes);
  return { docId: row.doc_id, outcome: 'fetched', sha256: digest };
}

export async function fetchCorpus(
  manifest: Manifest,
  config: ResolvedConfig,
  onLine?: (line: FetchLine) => void,
): Promise<FetchReport> {
  // Same fan-out key as the OCR/extract loop — perf.md notes network probably
  // wants a lower width than CPU, but nothing has needed the split yet, so
  // this rides PIPELINE_CONCURRENCY rather than adding a second knob. `onLine`
  // fires in completion order above width 1: every `source_url` here is a
  // local `file:` today, so this is unobservable until a manifest carries
  // `https://` rows.
  const lines = await mapWithConcurrency(manifest.documents, config.pipelineConcurrency, async (row) => {
    const line = await fetchRow(row, config);
    onLine?.(line);
    return line;
  });
  return {
    lines,
    cached: lines.filter((l) => l.outcome === 'cached').length,
    fetched: lines.filter((l) => l.outcome === 'fetched').length,
  };
}

export function summaryLine(report: FetchReport): string {
  return `${report.cached} cached, ${report.fetched} fetched`;
}
