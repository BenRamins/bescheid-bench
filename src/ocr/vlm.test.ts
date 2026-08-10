import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeSignals, rulesScoreOnly } from '../confidence/signals.ts';
import { gate } from '../gate/gate.ts';
import { WrongModelLoaded } from '../llm/resolve.ts';
import { resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { analyzeDocument, cachePathFor, readCachedOcr, writeCachedOcr } from './analyze.ts';
import { ocrConfidence, type OcrResult } from './types.ts';
import { createVlmAdapter, linesFrom, VlmOcrAdapter } from './vlm.ts';

/**
 * R9a — the vision OCR arm, and the confidence it refuses to invent.
 *
 * Every backend here is stubbed. The point of the adapter is that it talks to a
 * 35B model on this machine, and a suite that needed one would be green on
 * exactly one laptop.
 */

const VISION_MODEL = 'Keyven/german-ocr-3.1';
const TEXT_MODEL = 'unsloth/Qwen3.6-35B-A3B-GGUF';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchConfig(overrides: Partial<ResolvedConfig> = {}): ResolvedConfig {
  const dir = mkdtempSync(join(tmpdir(), 'vlm-'));
  temps.push(dir);
  return { ...resolveConfig(), dataDir: dir, ocrAdapter: 'vlm', ...overrides };
}

interface StubOptions {
  /** What the endpoint says it is serving. */
  serving?: string;
  transcription?: string;
  status?: number;
}

/** A stub that answers both `/v1/models` and the chat endpoint, recording what it saw. */
function stubVision(options: StubOptions = {}): {
  fetchImpl: typeof fetch;
  bodies: () => unknown[];
  paths: () => string[];
} {
  const bodies: unknown[] = [];
  const paths: string[] = [];

  const fetchImpl = (async (input: unknown, init?: RequestInit) => {
    const url = new URL(String(input));
    paths.push(url.pathname);

    if (url.pathname === '/v1/models') {
      return new Response(
        JSON.stringify({ object: 'list', data: [{ id: options.serving ?? VISION_MODEL }] }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }

    bodies.push(JSON.parse(String(init?.body ?? '{}')));
    if (options.status !== undefined && options.status !== 200) {
      return new Response('nope', { status: options.status });
    }
    const content = options.transcription ?? 'Finanzamt München\nBescheiddatum: 22.04.2025';
    const body =
      url.pathname === '/api/chat'
        ? { message: { role: 'assistant', content } }
        : { choices: [{ message: { role: 'assistant', content } }] };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;

  return { fetchImpl, bodies: () => bodies, paths: () => paths };
}

/**
 * A real 40x60 PNG.
 *
 * It has to be a *valid* image, and that is a lesson rather than a detail. The
 * first version of this helper wrote eight plausible-looking JPEG bytes
 * (`ff d8 ff e0 01 02 03 04`), on the reasoning that the adapter only base64s
 * them and never decodes. It does decode them, and `@napi-rs/canvas` did not
 * reject the garbage — it **segfaulted**, taking the vitest worker with it. The
 * run then reported "64 of 65 files passed" while this file's eighteen tests
 * never executed, which is the worst failure shape available: green, and
 * eighteen assertions short.
 *
 * `readImageSize` now parses the header in ordinary JavaScript and refuses
 * malformed bytes before the native decoder sees them. The case is pinned in
 * `page-image.test.ts`.
 */
const PAGE_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACgAAAA8CAYAAAAUufjgAAAABHNCSVQICAgIfAhkiAAAAAFzUkdCAK7OHOkAAADISURBVGiB7dc9CoNQEEXha0jr8tyBtb0uwd7OHbgKtyBvJ2IpL50E8kKEgz+Be8qpPqYYmCzGGHXjHlcDfmUgzUCagTQDaR/AaZrU970kKYSgruuucG3t3uC6rsdKvrQLOM+z6ro+XpNoFzDPc7Vte7wmURI4DIOqqtpQy7KoaZqzbZKkZ2pYFIXKslQIQeM4nq966//OzN0ykJb5J4EZSDOQZiDNQJqBNANpBtIMpBlIM5BmIM1AmoE0A2kG0gykGUgzkGYg7QUnPCoWMblVrAAAAABJRU5ErkJggg==',
  'base64',
);

function jpegAt(dir: string, name = 'page.png'): string {
  const path = join(dir, name);
  writeFileSync(path, PAGE_PNG);
  return path;
}

describe('VlmOcrAdapter — transport', () => {
  it('sends an inline image content part under the openai transport', async () => {
    const stub = stubVision();
    const dir = mkdtempSync(join(tmpdir(), 'vlm-img-'));
    temps.push(dir);

    const result = await new VlmOcrAdapter({
      baseUrl: 'http://127.0.0.1:1',
      model: VISION_MODEL,
      transport: 'openai',
      fetchImpl: stub.fetchImpl,
    }).analyze(jpegAt(dir), 'page-1');

    expect(result.source).toBe('vlm');
    expect(result.pages[0]!.text).toContain('Finanzamt München');
    expect(stub.paths()).toContain('/v1/chat/completions');

    const body = stub.bodies()[0] as { messages: { content: { type: string }[] }[] };
    const parts = body.messages[0]!.content;
    expect(parts.map((p) => p.type)).toEqual(['text', 'image_url']);
  });

  it('sends a base64 array and think:false under the ollama transport', async () => {
    const stub = stubVision();
    const dir = mkdtempSync(join(tmpdir(), 'vlm-img-'));
    temps.push(dir);

    await new VlmOcrAdapter({
      baseUrl: 'http://127.0.0.1:1',
      model: VISION_MODEL,
      transport: 'ollama',
      fetchImpl: stub.fetchImpl,
    }).analyze(jpegAt(dir), 'page-1');

    expect(stub.paths()).toContain('/api/chat');
    const body = stub.bodies()[0] as {
      think: boolean;
      messages: { content: string; images: string[] }[];
    };
    // The two shapes are not interchangeable; the vendor documents both.
    expect(body.think).toBe(false);
    expect(typeof body.messages[0]!.content).toBe('string');
    expect(body.messages[0]!.images).toHaveLength(1);
  });

  it('sends the original image bytes rather than a re-render', async () => {
    const stub = stubVision();
    const dir = mkdtempSync(join(tmpdir(), 'vlm-img-'));
    temps.push(dir);
    const path = jpegAt(dir);

    await new VlmOcrAdapter({
      baseUrl: 'http://127.0.0.1:1',
      model: VISION_MODEL,
      transport: 'ollama',
      fetchImpl: stub.fetchImpl,
    }).analyze(path, 'page-1');

    const body = stub.bodies()[0] as { messages: { images: string[] }[] };
    // Byte-identical: R9b compares two engines, and the comparison is void if
    // one of them read a resampled copy.
    expect(body.messages[0]!.images[0]).toBe(readFileSync(path).toString('base64'));
  });

  it('reports an unreachable backend as a named failure, never an exception', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vlm-img-'));
    temps.push(dir);
    const stub = stubVision({ status: 503 });

    const result = await new VlmOcrAdapter({
      baseUrl: 'http://127.0.0.1:1',
      model: VISION_MODEL,
      transport: 'openai',
      fetchImpl: stub.fetchImpl,
    }).analyze(jpegAt(dir), 'page-1');

    expect(result.failure?.reason).toBe('ocr_engine_unavailable');
    expect(result.source).toBe('none');
  });

  it('reports a zero-byte file without asking the model anything', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vlm-img-'));
    temps.push(dir);
    const path = join(dir, 'empty.jpg');
    writeFileSync(path, '');
    const stub = stubVision();

    const result = await new VlmOcrAdapter({
      baseUrl: 'http://127.0.0.1:1',
      model: VISION_MODEL,
      transport: 'openai',
      fetchImpl: stub.fetchImpl,
    }).analyze(path, 'empty');

    expect(result.failure?.reason).toBe('empty_file');
    expect(stub.paths()).toEqual([]);
  });
});

describe('VlmOcrAdapter — R0.T9: guard every call by model class', () => {
  it('raises WrongModelLoaded and writes no result when the endpoint serves a text model', async () => {
    const config = scratchConfig();
    const dir = mkdtempSync(join(tmpdir(), 'vlm-img-'));
    temps.push(dir);
    // The endpoint is up, answers /v1/models, and is holding the *extraction*
    // model. Sending a page image here returns prose that reads like a
    // transcription and nothing downstream could tell.
    const stub = stubVision({ serving: TEXT_MODEL });

    const adapter = new VlmOcrAdapter({
      baseUrl: 'http://127.0.0.1:1',
      model: VISION_MODEL,
      transport: 'openai',
      fetchImpl: stub.fetchImpl,
    });

    await expect(adapter.analyze(jpegAt(dir), 'guarded')).rejects.toBeInstanceOf(WrongModelLoaded);

    // The payload never left, and nothing was cached.
    expect(stub.paths()).toEqual(['/v1/models']);
    expect(readCachedOcr(config, 'guarded', 'x'.repeat(64), 'vlm')).toBeNull();
  });

  it('names both the expected and the actual model', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vlm-img-'));
    temps.push(dir);
    const stub = stubVision({ serving: TEXT_MODEL });

    const error = await new VlmOcrAdapter({
      baseUrl: 'http://127.0.0.1:1',
      model: VISION_MODEL,
      transport: 'openai',
      fetchImpl: stub.fetchImpl,
    })
      .analyze(jpegAt(dir), 'guarded')
      .then(
        () => {
          throw new Error('expected a rejection');
        },
        (e: WrongModelLoaded) => e,
      );

    expect(error.expected).toBe(VISION_MODEL);
    expect(error.actual).toBe(TEXT_MODEL);
  });
});

describe('R9a.T3 — no synthesised confidence', () => {
  it('records a null confidence on every page and region', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vlm-img-'));
    temps.push(dir);
    const stub = stubVision({
      transcription: 'Stadt Bonn\nGebührenbescheid\nRechtsbehelfsbelehrung\nEinspruch binnen Monatsfrist',
    });

    const result = await new VlmOcrAdapter({
      baseUrl: 'http://127.0.0.1:1',
      model: VISION_MODEL,
      transport: 'openai',
      fetchImpl: stub.fetchImpl,
    }).analyze(jpegAt(dir), 'page-1');

    expect(result.pages[0]!.confidence).toBeNull();
    for (const region of result.pages[0]!.regions) expect(region.confidence).toBeNull();
    expect(ocrConfidence(result)).toBeNull();

    // Nothing numeric masquerading as a confidence anywhere in the record.
    const serialised = JSON.stringify(result);
    expect(serialised).toContain('"confidence": null'.replace(/\s+/g, ''));
  });

  it('a null OCR signal produces needs_review with a reason naming it', () => {
    const signals = computeSignals({
      ocrConfidence: null,
      ocrFailed: false,
      fields: null,
      repaired: false,
      checks: [{ name: 'c', passed: true, reason: 'fine', severity: 'soft' }],
    });
    expect(signals.ocr).toBeNull();

    const outcome = gate({
      signals: { ...signals, schema: 1, rules: rulesScoreOnly(1) },
      checks: [{ name: 'c', passed: true, reason: 'fine', severity: 'soft' }],
      deadlineStatus: 'resolved',
      deadlineUnresolvedReason: null,
      threshold: 0.85,
    });

    expect(outcome.gate_decision).toBe('needs_review');
    expect(outcome.gate_reason).toContain('unavailable');
    expect(outcome.gate_reason).toContain('ocr');
  });

  it('holds even when every other signal is perfect — absence is not a low score', () => {
    const outcome = gate({
      signals: { ocr: null, schema: 1, rules: rulesScoreOnly(1) },
      checks: [{ name: 'c', passed: true, reason: 'fine', severity: 'soft' }],
      deadlineStatus: 'resolved',
      deadlineUnresolvedReason: null,
      threshold: 0,
    });
    // Threshold 0: nothing could be below it. The hold is the absence itself.
    expect(outcome.gate_decision).toBe('needs_review');
    expect(outcome.document_confidence).toBe(1);
  });

  it('keeps a measured zero distinct from an unmeasured signal', () => {
    const failedRead = computeSignals({
      ocrConfidence: null,
      ocrFailed: true,
      fields: null,
      repaired: false,
      checks: [],
    });
    // A file that could not be opened *was* measured: nothing was read.
    expect(failedRead.ocr).toBe(0);
  });
});

describe('R9a.T4 — the vision cache is its own namespace', () => {
  it('writes to cache/ocr-vlm and leaves the tesseract cache untouched', async () => {
    const config = scratchConfig();
    const dir = mkdtempSync(join(tmpdir(), 'vlm-img-'));
    temps.push(dir);
    const path = jpegAt(dir);
    const stub = stubVision();

    const adapter = new VlmOcrAdapter({
      baseUrl: 'http://127.0.0.1:1',
      model: VISION_MODEL,
      transport: 'openai',
      fetchImpl: stub.fetchImpl,
    });

    const first = await analyzeDocument('bench-1', { config, adapter, path });
    expect(first.cacheHit).toBe(false);
    expect(cachePathFor(config, 'bench-1', 'vlm')).toContain('ocr-vlm');
    expect(cachePathFor(config, 'bench-1', 'local')).not.toContain('ocr-vlm');

    const second = await analyzeDocument('bench-1', { config, adapter, path });
    expect(second.cacheHit).toBe(true);
    // A cache hit makes no model call at all — R9a.T4's re-run assertion.
    expect(stub.paths().filter((p) => p !== '/v1/models')).toHaveLength(1);
  });

  it('does not serve a tesseract result to the vision adapter or the reverse', () => {
    const config = scratchConfig();
    const local: OcrResult = {
      doc_id: 'shared',
      sha256: 'a'.repeat(64),
      adapter: 'local',
      adapter_version: 'whatever',
      source: 'tesseract',
      pages: [{ number: 1, text: 'read by tesseract', confidence: 0.9, regions: [] }],
      failure: null,
      analysed_at: new Date().toISOString(),
    };
    mkdirSync(join(config.dataDir, 'cache'), { recursive: true });
    writeCachedOcr(config, local);

    // The vision namespace has nothing for this document, whatever tesseract wrote.
    expect(readCachedOcr(config, 'shared', 'a'.repeat(64), 'vlm')).toBeNull();
  });
});

describe('linesFrom', () => {
  it('positions lines by reading order, which is the only spatial fact a transcription carries', () => {
    const lines = linesFrom('first\nsecond\nthird');
    expect(lines.map((l) => l.text)).toEqual(['first', 'second', 'third']);
    expect(lines[0]!.topFraction).toBe(0);
    expect(lines[2]!.topFraction).toBe(1);
  });

  it('reports a zero bbox rather than inventing coordinates the model never gave', () => {
    for (const line of linesFrom('a\nb')) {
      expect(line.bbox).toEqual({ x: 0, y: 0, width: 0, height: 0 });
      expect(line.confidence).toBeNull();
    }
  });

  it('drops blank lines so the region split is not skewed by spacing', () => {
    expect(linesFrom('a\n\n\nb').map((l) => l.text)).toEqual(['a', 'b']);
  });

  it('still splits out a remedy region, which is what classification reads', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'vlm-img-'));
    temps.push(dir);
    const stub = stubVision({
      transcription: 'Finanzamt Köln\nBescheid\nRechtsbehelfsbelehrung\nEinspruch binnen eines Monats',
    });
    const result = await new VlmOcrAdapter({
      baseUrl: 'http://127.0.0.1:1',
      model: VISION_MODEL,
      transport: 'openai',
      fetchImpl: stub.fetchImpl,
    }).analyze(jpegAt(dir), 'page-1');

    expect(result.pages[0]!.regions.map((r) => r.kind)).toContain('remedy');
  });
});

describe('createVlmAdapter', () => {
  it('binds by model id and raises rather than falling back to another engine', async () => {
    const stub = stubVision({ serving: TEXT_MODEL });
    await expect(
      createVlmAdapter(
        { ...resolveConfig(), ocrVlmModel: VISION_MODEL, ocrVlmBaseUrl: '', llmBaseUrl: '' },
        { fetchImpl: stub.fetchImpl, candidates: [{ baseUrl: 'http://127.0.0.1:1', via: 'test' }] },
      ),
    ).rejects.toThrow(/BackendNotFound|no endpoint serves/);
  });
});
