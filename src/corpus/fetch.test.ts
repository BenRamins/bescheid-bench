import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  HashMismatchError,
  SourceUnreachableError,
  fetchCorpus,
  fetchHttpCapped,
  fetchRow,
  parseHttpUrl,
  summaryLine,
} from './fetch.ts';
import type { Manifest, ManifestRow } from './manifest.ts';
import { resolveConfig, dataPaths, type ResolvedConfig } from '../meta/config.ts';
import { sourcePath, sourceUrlFor } from '../synth/generate.ts';

/**
 * The corpus these tests read is the one `$DATA_DIR` names — the fixture corpus
 * under `pnpm test` (R4). Both the bytes and the repo-relative `file:` URLs are
 * derived from the resolved config rather than hardcoded, so nothing here can
 * quietly reach back into the tree under evaluation.
 */
let PDF_BYTES: Uint8Array;
let PDF_SHA: string;
/** The `file:` URL the generator recorded for the document, `file:<repo-relative>`. */
let SOURCE_URL: string;

beforeAll(() => {
  const config = resolveConfig();
  PDF_BYTES = new Uint8Array(readFileSync(join(dataPaths(config).corpus, 'syn-1-000.pdf')));
  PDF_SHA = createHash('sha256').update(PDF_BYTES).digest('hex');
  SOURCE_URL = sourceUrlFor(config, sourcePath(config, 'syn-1-000'));
});

function scratchConfig(): ResolvedConfig {
  const dir = mkdtempSync(join(tmpdir(), 'fetch-'));
  return { ...resolveConfig(), dataDir: dir };
}

function rowFor(sourceUrl: string, sha = PDF_SHA): ManifestRow {
  return {
    doc_id: 'syn-1-000',
    source_url: sourceUrl,
    expected_sha256: sha,
    doctype_hint: 'grundsteuer_messbetrag',
    tier: 'clean',
  };
}

function manifestOf(rows: ManifestRow[]): Manifest {
  return { version: 1, provenance: 'synthetic', generated_by: 'test', documents: rows };
}

describe('fetch:corpus over file: sources', () => {
  it('fetches on the first run and caches on the second', async () => {
    const config = scratchConfig();
    const source = join(config.dataDir, 'source', 'syn-1-000.pdf');
    mkdirSync(join(config.dataDir, 'source'), { recursive: true });
    writeFileSync(source, PDF_BYTES);

    const manifest = manifestOf([rowFor(`file://${source.split('\\').join('/')}`)]);

    const first = await fetchCorpus(manifest, config);
    expect(summaryLine(first)).toBe('0 cached, 1 fetched');
    expect(existsSync(join(dataPaths(config).corpus, 'syn-1-000.pdf'))).toBe(true);

    const second = await fetchCorpus(manifest, config);
    expect(summaryLine(second)).toBe('1 cached, 0 fetched');
    expect(summaryLine(second)).toMatch(/^[0-9]+ cached, [0-9]+ fetched$/);

    rmSync(config.dataDir, { recursive: true, force: true });
  });

  it('reads a repo-relative file: url', async () => {
    const config = scratchConfig();
    // The synthetic generator writes `file:<path>/source/<id>.pdf`, resolved
    // against the repo root rather than the working directory.
    const manifest = manifestOf([rowFor(SOURCE_URL)]);
    const report = await fetchCorpus(manifest, config);
    expect(report.fetched).toBe(1);
    rmSync(config.dataDir, { recursive: true, force: true });
  });

  it('exits with the doc_id when an expected_sha256 has been mutated', async () => {
    const config = scratchConfig();
    const mutated = PDF_SHA.slice(0, 63) + (PDF_SHA.endsWith('a') ? 'b' : 'a');
    const row = rowFor(SOURCE_URL, mutated);

    await expect(fetchRow(row, config)).rejects.toThrow(HashMismatchError);
    await expect(fetchRow(row, config)).rejects.toThrow(/syn-1-000/);
    // Nothing is written when the hash does not match.
    expect(existsSync(join(dataPaths(config).corpus, 'syn-1-000.pdf'))).toBe(false);

    rmSync(config.dataDir, { recursive: true, force: true });
  });

  it('names the document when its source cannot be reached', async () => {
    const config = scratchConfig();
    const row = rowFor(sourceUrlFor(config, sourcePath(config, 'does-not-exist')));
    await expect(fetchRow(row, config)).rejects.toThrow(SourceUnreachableError);
    rmSync(config.dataDir, { recursive: true, force: true });
  });

  it('re-fetches a cached file whose bytes no longer match the manifest', async () => {
    const config = scratchConfig();
    mkdirSync(dataPaths(config).corpus, { recursive: true });
    writeFileSync(join(dataPaths(config).corpus, 'syn-1-000.pdf'), 'not the document');

    const line = await fetchRow(rowFor(SOURCE_URL), config);
    expect(line.outcome).toBe('fetched');
    expect(line.sha256).toBe(PDF_SHA);

    rmSync(config.dataDir, { recursive: true, force: true });
  });
});

describe('fetch:corpus over https sources', () => {
  let server: Server;
  let origin = '';

  beforeAll(async () => {
    server = createServer((request, response) => {
      if (request.url === '/ok.pdf') {
        response.writeHead(200, { 'content-type': 'application/pdf' });
        response.end(Buffer.from(PDF_BYTES));
        return;
      }
      response.writeHead(404).end();
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const address = server.address();
    origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
  });

  afterAll(async () => {
    await new Promise<void>((done) => server.close(() => done()));
  });

  it('downloads a remote row and verifies its hash', async () => {
    const config = scratchConfig();
    const report = await fetchCorpus(manifestOf([rowFor(`${origin}/ok.pdf`)]), config);
    expect(summaryLine(report)).toBe('0 cached, 1 fetched');
    rmSync(config.dataDir, { recursive: true, force: true });
  });

  it('still fetches from loopback when the scheme is spelled HTTP:// (AMT-129 over-refusal guard)', async () => {
    const config = scratchConfig();
    const shouted = origin.replace(/^http:/i, 'HTTP:');
    const report = await fetchCorpus(manifestOf([rowFor(`${shouted}/ok.pdf`)]), config);
    expect(summaryLine(report)).toBe('0 cached, 1 fetched');
    rmSync(config.dataDir, { recursive: true, force: true });
  });

  it('names the document on an HTTP error rather than writing a truncated file', async () => {
    const config = scratchConfig();
    await expect(fetchRow(rowFor(`${origin}/missing.pdf`), config)).rejects.toThrow(/syn-1-000/);
    rmSync(config.dataDir, { recursive: true, force: true });
  });
});

/**
 * Built via fromCharCode so the source carries no literal backslash to
 * miscount — the same approach `probe-verify-loopback-gate.ts` uses.
 */
const BACKSLASH = String.fromCharCode(92);

describe('parseHttpUrl', () => {
  it.each([
    ['http://example.com/x', 'http:', 'example.com'],
    ['HTTP://example.com/x', 'http:', 'example.com'],
    ['http:/example.com/x', 'http:', 'example.com'],
    [`http:${BACKSLASH}${BACKSLASH}example.com${BACKSLASH}x`, 'http:', 'example.com'],
    [' http://example.com/x', 'http:', 'example.com'],
    ['HTTPS://example.com/x', 'https:', 'example.com'],
  ])('parses %j to protocol %s, hostname %s', (url, protocol, hostname) => {
    const parsed = parseHttpUrl(url);
    expect(parsed).not.toBeNull();
    expect(parsed?.protocol).toBe(protocol);
    expect(parsed?.hostname).toBe(hostname);
  });

  it.each(['file:corpus/x.pdf', 'ftp://example.com/x', 'data:text/plain,x', 'not a url', 'corpus/x.pdf'])(
    'returns null for %j',
    (url) => {
      expect(parseHttpUrl(url)).toBeNull();
    },
  );
});

describe('fetchHttpCapped scheme gate — parsed protocol, not a string prefix (AMT-129)', () => {
  // TEST-NET-1, RFC 5737: guaranteed unroutable and non-resolving. With the
  // fix in place the gate refuses before any of these ever reach `fetch()`.
  it.each([
    'http://192.0.2.1/x',
    'HTTP://192.0.2.1/x',
    'http:/192.0.2.1/x',
    `http:${BACKSLASH}${BACKSLASH}192.0.2.1${BACKSLASH}x`,
    ' http://192.0.2.1/x',
  ])('refuses %j as plaintext http, not loopback', async (url) => {
    await expect(fetchHttpCapped(url, 'gate-test')).rejects.toThrow(
      /plaintext http is only fetched from loopback/,
    );
  });

  it('refuses HTTP://192.0.2.1/x synchronously, not after a network timeout', async () => {
    const t0 = Date.now();
    await expect(fetchHttpCapped('HTTP://192.0.2.1/x', 'gate-timing')).rejects.toThrow(
      /plaintext http is only fetched from loopback/,
    );
    // A refusal is a synchronous comparison; the pre-fix regression was a
    // ~10.6s timeout against an unroutable address. This bound makes a
    // reopened AMT-129 fail loud and slow rather than merely wrong.
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('refuses a non-http(s) scheme by name, naming the id', async () => {
    await expect(fetchHttpCapped('ftp://example.com/x', 'ftp-id')).rejects.toThrow(SourceUnreachableError);
    await expect(fetchHttpCapped('ftp://example.com/x', 'ftp-id')).rejects.toThrow(/ftp-id/);
  });

  it('refuses an unparseable URL by name, naming the id', async () => {
    await expect(fetchHttpCapped('not a url', 'bad-url-id')).rejects.toThrow(SourceUnreachableError);
    await expect(fetchHttpCapped('not a url', 'bad-url-id')).rejects.toThrow(/bad-url-id/);
  });
});
