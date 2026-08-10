import { existsSync, readFileSync } from 'node:fs';
import { assertEndpointServes, resolveRole, type ResolveOptions } from '../llm/resolve.ts';
import type { ResolvedConfig } from '../meta/config.ts';
import { rasterisePdf } from '../synth/raster.ts';
import {
  isPageImage,
  MAX_PAGE_IMAGE_SIDE,
  mimeForImage,
  normalisePageImage,
  UndecodableImage,
} from './page-image.ts';
import { buildRegions, type PositionedLine } from './regions.ts';
import {
  OcrFailure,
  type OcrAdapter,
  type OcrFailureReason,
  type OcrPage,
  type OcrResult,
} from './types.ts';
import { sha256Of } from './local.ts';

/**
 * `VlmOcrAdapter` — page images to a locally-served vision model. R9a.
 *
 * The third `OcrAdapter`, behind the same `analyze(path, docId)` shape as the
 * other two, selected with `OCR_ADAPTER=vlm`. It exists to answer one question
 * honestly: on real German document scans, does a vision model read better than
 * tesseract? R9b scores that, and R9b is allowed to conclude that tesseract wins
 * — a comparison that always vindicates the newer component is not a comparison.
 *
 * Everything here runs on this machine. Run-2 locked decision 9 makes that
 * permanent: the network exists to *acquire* documents, never to process them.
 *
 * Three details that are not interchangeable and cost a run if guessed:
 *
 * - **Transport.** Under `OCR_VLM_TRANSPORT=openai` the image is an inline
 *   `image_url` content part with a `data:` URI. Under `ollama` it is a separate
 *   base64 array on the message and the request sets `"think": false`. The
 *   vendors document these differently because they *are* different; one shape
 *   does not work on both.
 * - **The image, not a re-render.** A page that arrives as an image is sent as
 *   those bytes. Rasterising a JPEG through a PDF to get back to pixels would
 *   resample it, and then the two engines in R9b's comparison would not be
 *   reading the same input. PDFs are rasterised because there is no alternative.
 * - **The model is asserted before the payload is sent** — R0.T9. An image sent
 *   to a text model returns prose that looks like a transcription, and nothing
 *   downstream can tell. `WrongModelLoaded` is raised and no result is written.
 */

/** Recognition is bounded by the same page limit the local adapter uses. */
export const VLM_MAX_PAGES = 20;

/** Render dpi for PDF pages. Matches the degraded tier's own 150 dpi. */
export const VLM_DPI = 150;

/**
 * The transcription instruction.
 *
 * Deliberately not a prompt file under `prompts/`: those are versioned because
 * changing one changes an *extraction* result that a metric is computed from,
 * and this one changes an OCR result whose only consumer is a character-accuracy
 * figure that names its engine. Kept here, next to the transport that sends it.
 */
export const VLM_OCR_INSTRUCTION =
  'Transcribe all text in this document image exactly as printed, preserving line ' +
  'breaks and reading order. Do not translate, summarise, correct or explain. ' +
  'Output only the transcription.';

export interface VlmOptions {
  baseUrl: string;
  model: string;
  transport: 'openai' | 'ollama';
  apiKey?: string | undefined;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
  /**
   * Re-assert the endpoint's loaded model before every image — R0.T9. Off only
   * where the caller has already asserted it for a batch.
   */
  assertModel?: boolean | undefined;
  resolveOptions?: ResolveOptions | undefined;
}

/** Everything about this adapter that can change what it returns. A change is a cache miss. */
export function vlmAdapterVersion(options: Pick<VlmOptions, 'model' | 'transport'>): string {
  const parts = `vlm-${options.transport}-${options.model}-dpi${VLM_DPI}-max${MAX_PAGE_IMAGE_SIDE}-i1`;
  return parts.replace(/[^a-zA-Z0-9.-]/g, '_');
}

interface OpenAiChatResponse {
  choices?: { message?: { content?: unknown } }[];
  error?: { message?: unknown } | string;
}

interface OllamaChatResponse {
  message?: { content?: unknown };
  error?: unknown;
}

export class VlmOcrAdapter implements OcrAdapter {
  readonly name = 'vlm';

  constructor(private readonly options: VlmOptions) {}

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  /** One page image to the model, returning its transcription. */
  async transcribe(image: Uint8Array, mime: string): Promise<string> {
    if (this.options.assertModel !== false) {
      // Before the bytes leave, not after. R0.T9.
      await assertEndpointServes(this.options.baseUrl, this.options.model, {
        ...(this.options.resolveOptions ?? {}),
        ...(this.options.apiKey === undefined ? {} : { apiKey: this.options.apiKey }),
        ...(this.options.fetchImpl === undefined ? {} : { fetchImpl: this.options.fetchImpl }),
      });
    }

    const base64 = Buffer.from(image).toString('base64');
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.options.apiKey !== undefined && this.options.apiKey !== '') {
      headers.Authorization = `Bearer ${this.options.apiKey}`;
    }

    const [path, body] =
      this.options.transport === 'ollama'
        ? [
            '/api/chat',
            {
              model: this.options.model,
              stream: false,
              // Both documented by the vendor: images ride as a separate base64
              // array on the message, and `think` is disabled so the answer is
              // the transcription rather than a reasoning trace wrapped around one.
              think: false,
              messages: [{ role: 'user', content: VLM_OCR_INSTRUCTION, images: [base64] }],
            },
          ]
        : [
            '/v1/chat/completions',
            {
              model: this.options.model,
              stream: false,
              temperature: 0,
              messages: [
                {
                  role: 'user',
                  content: [
                    { type: 'text', text: VLM_OCR_INSTRUCTION },
                    { type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } },
                  ],
                },
              ],
            },
          ];

    let response: Response;
    try {
      response = await this.fetchImpl(new URL(path, this.options.baseUrl), {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 600_000),
      });
    } catch (error) {
      throw new OcrFailure(
        'ocr_engine_unavailable',
        `the vision model at ${this.options.baseUrl} could not be reached: ${String(error)}`,
      );
    }

    if (!response.ok) {
      throw new OcrFailure(
        'ocr_engine_unavailable',
        `the vision model at ${this.options.baseUrl} returned HTTP ${response.status}`,
      );
    }

    if (this.options.transport === 'ollama') {
      const parsed = (await response.json()) as OllamaChatResponse;
      if (parsed.error !== undefined) {
        throw new OcrFailure('ocr_engine_unavailable', `vision model error: ${String(parsed.error)}`);
      }
      return typeof parsed.message?.content === 'string' ? parsed.message.content : '';
    }

    const parsed = (await response.json()) as OpenAiChatResponse;
    if (parsed.error !== undefined) {
      const message = typeof parsed.error === 'string' ? parsed.error : String(parsed.error.message);
      throw new OcrFailure('ocr_engine_unavailable', `vision model error: ${message}`);
    }
    const content = parsed.choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : '';
  }

  async analyze(path: string, docId: string): Promise<OcrResult> {
    const analysedAt = new Date().toISOString();
    const bytes = existsSync(path) ? new Uint8Array(readFileSync(path)) : new Uint8Array(0);
    const digest = sha256Of(bytes);

    const failed = (reason: OcrFailureReason, message: string): OcrResult => ({
      doc_id: docId,
      sha256: digest,
      adapter: this.name,
      adapter_version: vlmAdapterVersion(this.options),
      source: 'none',
      pages: [],
      failure: { reason, message },
      analysed_at: analysedAt,
    });

    if (bytes.byteLength === 0) return failed('empty_file', 'file is zero bytes');

    let images: { bytes: Uint8Array; mime: string }[];
    if (isPageImage(path)) {
      // Normalised, not re-encoded: an image inside the cap comes back
      // byte-identical, so both engines in R9b's comparison read the same
      // pixels. Over the cap it is reduced — see `MAX_PAGE_IMAGE_SIDE` for the
      // 4096-token slot that forces it.
      try {
        const normalised = await normalisePageImage(bytes, mimeForImage(path));
        images = [{ bytes: normalised.bytes, mime: normalised.mime }];
      } catch (error) {
        // F3 spec rule 4: a file this adapter cannot read comes back as a named
        // reason, never as an exception past the pipeline boundary.
        if (error instanceof UndecodableImage) return failed('corrupt', error.message);
        throw error;
      }
    } else {
      try {
        const { canvas } = await rasterisePdf(bytes, VLM_DPI);
        images = [{ bytes: new Uint8Array(canvas.toBuffer('image/png')), mime: 'image/png' }];
      } catch (error) {
        const message = (error as Error).message;
        if (/password/i.test(message)) return failed('password_protected', message);
        return failed('corrupt', message);
      }
    }

    try {
      const pages: OcrPage[] = [];
      for (const [index, image] of images.entries()) {
        const text = await this.transcribe(image.bytes, image.mime);
        pages.push({
          number: index + 1,
          text,
          // R9a.T3. Not a placeholder, not a logprob, not a constant: this
          // engine reports no confidence and none is invented here.
          confidence: null,
          regions: buildRegions(linesFrom(text)),
        });
      }
      return {
        doc_id: docId,
        sha256: digest,
        adapter: this.name,
        adapter_version: vlmAdapterVersion(this.options),
        source: 'vlm',
        pages,
        failure: null,
        analysed_at: analysedAt,
      };
    } catch (error) {
      if (error instanceof OcrFailure) return failed(error.reason, error.message);
      throw error;
    }
  }
}

/**
 * Turn a transcription into positioned lines for the region split.
 *
 * The position is **reading order**, which is the only spatial information a
 * transcription carries — a line's index over the line count, rather than a
 * pixel coordinate the model never reported. The bounding box is therefore zero:
 * inventing one would put a made-up rectangle into a result file that says it
 * describes where text was found. `src/ocr/regions.ts` calls the split
 * presentational and nothing in the deadline path reads it, so an approximation
 * costs a nicer `pnpm explain` breakdown and nothing else.
 */
export function linesFrom(text: string): PositionedLine[] {
  const raw = text.split(/\r?\n/).map((line) => line.trim());
  const lines = raw.filter((line) => line !== '');
  return lines.map((line, index) => ({
    text: line,
    topFraction: lines.length <= 1 ? 0 : index / (lines.length - 1),
    bbox: { x: 0, y: 0, width: 0, height: 0 },
    confidence: null,
  }));
}

/**
 * The registry entry — `OCR_ADAPTER=vlm`.
 *
 * `selectOcrAdapter` is synchronous and binding an endpoint is not, so the
 * binding happens on the first `analyze` and is memoised. That also means a
 * process which never analyses anything never probes a backend, which is what
 * keeps `pnpm doctor` and the console from waking a vision model to answer a
 * question about configuration.
 */
export class LazyVlmAdapter implements OcrAdapter {
  readonly name = 'vlm';
  private bound: Promise<VlmOcrAdapter> | null = null;

  constructor(
    private readonly config: ResolvedConfig,
    private readonly resolveOptions: ResolveOptions = {},
  ) {}

  async analyze(path: string, docId: string): Promise<OcrResult> {
    this.bound ??= createVlmAdapter(this.config, this.resolveOptions);
    return (await this.bound).analyze(path, docId);
  }
}

/**
 * Build the adapter from config, binding the endpoint by model id — R0.
 *
 * Raises rather than falling back. An OCR adapter that quietly became a
 * different OCR adapter would put two engines' output under one name in the
 * comparison R9b exists to make.
 */
export async function createVlmAdapter(
  config: ResolvedConfig,
  resolveOptions: ResolveOptions = {},
): Promise<VlmOcrAdapter> {
  const bound = await resolveRole('ocr-vlm', 'OCR_VLM_MODEL', config.ocrVlmModel, {
    ...resolveOptions,
    preferredBaseUrl: config.ocrVlmBaseUrl === '' ? undefined : config.ocrVlmBaseUrl,
    otherBaseUrls: config.llmBaseUrl === '' ? [] : [config.llmBaseUrl],
    apiKey: config.ocrVlmApiKey === '' ? undefined : config.ocrVlmApiKey,
  });

  return new VlmOcrAdapter({
    baseUrl: bound.baseUrl,
    model: bound.modelId,
    transport: config.ocrVlmTransport === 'ollama' ? 'ollama' : 'openai',
    apiKey: bound.apiKey,
    resolveOptions,
  });
}
