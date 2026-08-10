import { resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { corpusIsProvablySynthetic, FixtureAdapter, writeFixture } from './fixture.ts';
import { LlamaCppAdapter } from './llamacpp.ts';
import { readContextSize } from './llamacpp-discovery.ts';
import { OllamaAdapter } from './ollama.ts';
import {
  BackendNotFound,
  ModelUnspecified,
  resolveRole,
  type ResolveOptions,
} from './resolve.ts';
import type { JsonSchema, LlmAdapter, LlmCompletion } from './types.ts';

/**
 * Does this failure mean "nobody started a backend", or "a backend is there and
 * the configuration is wrong"?
 *
 * Only the first is a reason to fall back to `FixtureAdapter`. `ModelUnspecified`
 * sits on both sides of the line and is split by what it found: no models loaded
 * is an absent machine, several models loaded is an unanswered question.
 */
function isAbsentBackend(error: unknown): boolean {
  if (error instanceof BackendNotFound) return true;
  if (error instanceof ModelUnspecified) return error.found.length === 0;
  return false;
}

/**
 * Wraps a live adapter so every successful answer is recorded as a fixture.
 *
 * F5.S1.T3 wants the suite to pass with Ollama stopped. Recording as we go means
 * the fixture set builds itself on any machine where a model *is* running, and
 * no fixture is ever hand-written — a fabricated "recorded" response would be a
 * lie about where a number came from.
 */
export class RecordingAdapter implements LlmAdapter {
  readonly name: string;

  constructor(
    private readonly inner: LlmAdapter,
    private readonly dir?: string,
  ) {
    this.name = inner.name;
  }

  async complete(prompt: string, jsonSchema: JsonSchema): Promise<LlmCompletion> {
    const completion = await this.inner.complete(prompt, jsonSchema);
    // Record only against a corpus that is provably synthetic — the mirror of
    // `FixtureAdapter`'s refusal to *derive* on one that is not. A fixture holds
    // the model's answer, which for `extract.v1` is exactly the authority and
    // the Aktenzeichen or Steuernummer off the document; `FIXTURE_DIR` is inside
    // the git working tree, so recording a run-2 pipeline would write a real
    // person's data into files the next `git add .` stages. Replay is untouched:
    // a fixture recorded earlier still answers on any corpus.
    if (
      corpusIsProvablySynthetic() &&
      typeof completion.value === 'object' &&
      completion.value !== null
    ) {
      writeFixture(prompt, jsonSchema, completion.value, completion.model, this.dir);
    }
    return completion;
  }
}

export interface LlmSelection {
  adapter: LlmAdapter;
  /** True when a live backend was requested but the fallback was taken. */
  fellBack: boolean;
  reachable: boolean;
  requested: string;
  /** The base URL bound, so every result can record where it came from — R0.T5. */
  endpoint?: string | undefined;
  /** The model id bound. Asked of the endpoint, never copied from intent. */
  model?: string | undefined;
  /**
   * How the endpoint was arrived at, for the operator reading a run log — or,
   * when the fallback was taken, the named error that caused it.
   */
  note?: string | undefined;
}

type LlmAdapterFactory = (
  config: ResolvedConfig,
  options: ResolveOptions,
) => Promise<LlmSelection>;

async function selectFixtureAdapter(): Promise<LlmSelection> {
  return { adapter: new FixtureAdapter(), fellBack: false, reachable: false, requested: 'fixture' };
}

/**
 * Bind the extraction backend by model id — R0.
 *
 * Both live adapters come through here, so there is exactly one notion of
 * "which endpoint holds the extraction model" and it is the same one `doctor`
 * prints. What each adapter still owns is its *dialect*: `llama-server` speaks
 * `POST /v1/chat/completions` with a `response_format` schema, Ollama speaks
 * `POST /api/generate` with `format`. Only the address is shared.
 *
 * Two outcomes are not the same and must never be collapsed:
 *
 * - **Nothing is serving the model.** Ordinary — nobody started a server. The
 *   run continues on `FixtureAdapter` and every result says so, exactly as
 *   F5.S1's fallback has always worked.
 * - **Something is there and the configuration cannot say which.** A rejected
 *   key, or two endpoints serving the same id, or an unset `EXTRACTION_MODEL`
 *   with several models loaded. Falling back here would turn a run that was
 *   supposed to measure a live model into a replay of recorded answers, over a
 *   one-line fix, and the note explaining it would scroll past. These are
 *   re-raised.
 *
 * The distinction is the whole point: "no backend" is a fact about the machine,
 * "ambiguous backend" is a fact about the configuration, and only one of them
 * is a reason to stop measuring.
 */
async function selectLiveAdapter(
  config: ResolvedConfig,
  requested: 'llamacpp' | 'ollama',
  options: ResolveOptions = {},
): Promise<LlmSelection> {
  let endpoint;
  try {
    endpoint = await resolveRole('extraction', 'EXTRACTION_MODEL', config.extractionModel, {
      ...options,
      preferredBaseUrl: config.llmBaseUrl === '' ? undefined : config.llmBaseUrl,
      otherBaseUrls: config.ocrVlmBaseUrl === '' ? [] : [config.ocrVlmBaseUrl],
      apiKey: config.llmApiKey === '' ? undefined : config.llmApiKey,
    });
  } catch (error) {
    if (!isAbsentBackend(error)) throw error;
    return {
      adapter: new FixtureAdapter(),
      fellBack: true,
      reachable: false,
      requested,
      note: `${(error as Error).name}: ${(error as Error).message}`,
    };
  }

  const inner =
    requested === 'ollama'
      ? new OllamaAdapter({ baseUrl: endpoint.baseUrl, model: endpoint.modelId })
      : new LlamaCppAdapter({
          baseUrl: endpoint.baseUrl,
          model: endpoint.modelId,
          apiKey: endpoint.apiKey,
        });

  const contextTokens = await readContextSize(endpoint.baseUrl);
  return {
    adapter: new RecordingAdapter(inner),
    fellBack: false,
    reachable: true,
    requested,
    endpoint: endpoint.baseUrl,
    model: endpoint.modelId,
    note:
      `${requested} at ${endpoint.baseUrl} serving ${endpoint.modelId}` +
      (contextTokens === null ? '' : `, ${contextTokens}-token context`) +
      ` (via ${endpoint.via})`,
  };
}

const selectOllamaAdapter = (
  config: ResolvedConfig,
  options: ResolveOptions = {},
): Promise<LlmSelection> => selectLiveAdapter(config, 'ollama', options);

const selectLlamaCppAdapter = (
  config: ResolvedConfig,
  options: ResolveOptions = {},
): Promise<LlmSelection> => selectLiveAdapter(config, 'llamacpp', options);

/**
 * The one place that knows LLM adapter names. Adding a backend (R6 / run-1
 * decision 8) means implementing `LlmAdapter` in a new file and adding one
 * entry here — `src/meta/config.ts` does not change. An unrecognised
 * `LLM_ADAPTER` value falls back to `ollama`.
 */
const LLM_ADAPTERS: Record<string, LlmAdapterFactory> = {
  fixture: selectFixtureAdapter,
  llamacpp: selectLlamaCppAdapter,
  ollama: selectOllamaAdapter,
};

/**
 * The recognised `LLM_ADAPTER` values, for callers that need to know which
 * name is effective without constructing an adapter — `src/console/backend-status.ts`
 * (OC-03) mirrors the `?? LLM_ADAPTERS.ollama!` fallback below against this
 * list rather than hardcoding a second copy of the registry's keys.
 */
export const LLM_ADAPTER_KEYS: readonly string[] = Object.keys(LLM_ADAPTERS);

let cached: LlmSelection | null = null;
let cachedFor: string | null = null;

/**
 * `resolveOptions` is a test seam and nothing else — production calls this with
 * a config alone. Passing it also bypasses the memoised probe, because a caller
 * pointing resolution at a different set of stub endpoints is asking a different
 * question and must not be answered from the previous one's cache.
 */
export async function selectLlmAdapter(
  config: ResolvedConfig = resolveConfig(),
  resolveOptions?: ResolveOptions,
): Promise<LlmSelection> {
  if (resolveOptions !== undefined) {
    const factory = LLM_ADAPTERS[config.llmAdapter] ?? LLM_ADAPTERS.ollama!;
    return factory(config, resolveOptions);
  }

  if (cached !== null && cachedFor === config.llmAdapter) return cached;

  const factory = LLM_ADAPTERS[config.llmAdapter] ?? LLM_ADAPTERS.ollama!;
  cached = await factory(config, {});
  cachedFor = config.llmAdapter;
  return cached;
}

/** Tests and long-lived processes reset the memoised probe. */
export function resetLlmSelection(): void {
  cached = null;
  cachedFor = null;
}
