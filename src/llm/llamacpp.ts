import { REPAIR_INSTRUCTION } from './ollama.ts';
import { BackendAuthRejected } from './resolve.ts';
import {
  LLM_TIMEOUT_MS,
  LlmUnavailable,
  parseModelJson,
  type JsonSchema,
  type LlmAdapter,
  type LlmCompletion,
} from './types.ts';

/**
 * `LlamaCppAdapter` — a GGUF already on disk, served by `llama-server`.
 *
 * The third backend behind `LlmAdapter`, added the way README § Local now,
 * Azure later says a backend is added: one new file, one entry in
 * `src/llm/select.ts`, and `src/meta/config.ts` untouched.
 *
 * It exists because the model this host actually has is a 22 GB GGUF that
 * Unsloth Studio already serves — and importing it into Ollama would copy every
 * byte a second time to reach a model that is otherwise identical. The two
 * servers differ only in dialect:
 *
 * | | Ollama | llama-server |
 * |---|---|---|
 * | liveness | `GET /api/tags` | `GET /v1/models` |
 * | generate | `POST /api/generate` | `POST /v1/chat/completions` |
 * | schema | `format` | `response_format.json_schema` |
 * | answer | `response` | `choices[0].message.content` |
 *
 * What matters is the third row. F5 spec rule 3 leans on decoding being
 * *constrained* by the schema rather than merely prompted with it, and
 * llama.cpp compiles the schema to a GBNF grammar, so that guarantee survives
 * the swap. The repair retry below is kept all the same: a grammar can force
 * well-formed JSON without forcing a *correct* answer, and the retry is what
 * F5.S2 counts on when a local model returns the shape but not the sense.
 *
 * The model name still is not taken on trust. R0 turned it around: `.env` names
 * the id this run *wants* (`EXTRACTION_MODEL`), and `src/llm/resolve.ts` hands
 * this adapter the base URL of the endpoint that answered `GET /v1/models` with
 * that id. So `provenance.model` remains a claim about which weights produced
 * the fields rather than a copy of someone's intent — the difference is that it
 * now also survives a second model being loaded on another port.
 */

export interface LlamaCppOptions {
  baseUrl: string;
  model: string;
  /**
   * Unsloth Studio's external API rejects an unauthenticated request with 401;
   * the `llama-server` processes behind it take none. Sent when present, omitted
   * when not, so one adapter covers both without a second class.
   */
  apiKey?: string | undefined;
  timeoutMs?: number | undefined;
}

interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatResponse {
  choices?: { message?: { content?: unknown } }[];
  error?: { message?: unknown } | string;
}

/** Enough of a failing body to diagnose it, never so much that it floods a log. */
function excerpt(text: string, limit = 300): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > limit ? `${flat.slice(0, limit)}…` : flat;
}

export class LlamaCppAdapter implements LlmAdapter {
  readonly name = 'llamacpp';

  constructor(private readonly options: LlamaCppOptions) {}

  private async chat(messages: ChatMessage[], schema: JsonSchema): Promise<string> {
    let response: Response;
    try {
      response = await fetch(new URL('/v1/chat/completions', this.options.baseUrl), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(this.options.apiKey === undefined || this.options.apiKey === ''
            ? {}
            : { Authorization: `Bearer ${this.options.apiKey}` }),
        },
        body: JSON.stringify({
          model: this.options.model,
          messages,
          stream: false,
          temperature: 0,
          // Constrained decoding: llama.cpp compiles this schema to a grammar.
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'extraction', strict: true, schema },
          },
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? LLM_TIMEOUT_MS),
      });
    } catch (error) {
      throw new LlmUnavailable(
        `llama-server at ${this.options.baseUrl} could not be reached: ${String(error)}`,
      );
    }

    // A rejected key is a configuration failure, never an absent backend — R0.T3.
    // `LlmUnavailable` would be caught by `src/extract/pipeline.ts` and charged
    // to the document, turning a missing credential into a corpus that quietly
    // skipped every row.
    if (response.status === 401 || response.status === 403) {
      throw new BackendAuthRejected(
        this.options.baseUrl,
        this.options.apiKey !== undefined && this.options.apiKey !== '',
      );
    }

    if (!response.ok) {
      // The body, not just the status. The likeliest failure here is a prompt
      // longer than the server's context slot, and llama-server says so in the
      // body while the status code says only "400" — which would send the
      // operator hunting for a network fault that is not there.
      const detail = excerpt(await response.text().catch(() => ''));
      throw new LlmUnavailable(
        `llama-server at ${this.options.baseUrl} returned HTTP ${response.status}` +
          (detail === '' ? '' : `: ${detail}`),
      );
    }

    const body = (await response.json()) as ChatResponse;
    if (body.error !== undefined) {
      const message = typeof body.error === 'string' ? body.error : String(body.error.message);
      throw new LlmUnavailable(`llama-server error: ${message}`);
    }

    const content = body.choices?.[0]?.message?.content;
    return typeof content === 'string' ? content : '';
  }

  async complete(prompt: string, jsonSchema: JsonSchema): Promise<LlmCompletion> {
    const first = await this.chat([{ role: 'user', content: prompt }], jsonSchema);
    const parsed = parseModelJson(first);
    if (parsed.ok) {
      return { value: parsed.value, mode: 'llamacpp', model: this.options.model, endpoint: this.options.baseUrl, repaired: false };
    }

    // One repair retry, per F5 spec rule 3 — the same budget `OllamaAdapter`
    // gets. Carried as a third turn rather than appended to the prompt string,
    // because this endpoint has a conversation to put it in and a model reads
    // its own bad answer more reliably when it is labelled as its own.
    const second = await this.chat(
      [
        { role: 'user', content: prompt },
        { role: 'assistant', content: first },
        { role: 'user', content: REPAIR_INSTRUCTION },
      ],
      jsonSchema,
    );
    const retried = parseModelJson(second);
    if (retried.ok) {
      return { value: retried.value, mode: 'llamacpp', model: this.options.model, endpoint: this.options.baseUrl, repaired: true };
    }

    // Returned rather than thrown: the extractor owns the SchemaViolation, so
    // the same rejection path covers a malformed answer from any adapter.
    return { value: second, mode: 'llamacpp', model: this.options.model, endpoint: this.options.baseUrl, repaired: true };
  }
}
