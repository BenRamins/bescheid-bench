import {
  LLM_TIMEOUT_MS,
  LlmUnavailable,
  parseModelJson,
  type JsonSchema,
  type LlmAdapter,
  type LlmCompletion,
} from './types.ts';

/**
 * `OllamaAdapter` — the local model, with schema-constrained structured output.
 *
 * Ollama takes a JSON schema in `format` and constrains decoding to it, which is
 * the mechanism F5 spec rule 3 leans on. Local models still drift, so one repair
 * retry is built in: the first malformed answer is fed back with the parse error
 * and asked again, exactly once. A second failure is a `SchemaViolation` and no
 * result file is written.
 */

export const REPAIR_INSTRUCTION =
  'Your previous answer was not valid JSON for the required schema. ' +
  'Return only a JSON object matching the schema. No prose, no code fence.';

export interface OllamaOptions {
  baseUrl: string;
  model: string;
  timeoutMs?: number;
}

interface OllamaGenerateResponse {
  response?: string;
  error?: string;
}

export class OllamaAdapter implements LlmAdapter {
  readonly name = 'ollama';

  constructor(private readonly options: OllamaOptions) {}

  private async generate(prompt: string, schema: JsonSchema): Promise<string> {
    let response: Response;
    try {
      response = await fetch(new URL('/api/generate', this.options.baseUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: this.options.model,
          prompt,
          stream: false,
          // Constrained decoding: Ollama accepts a JSON schema here.
          format: schema,
          options: { temperature: 0 },
        }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? LLM_TIMEOUT_MS),
      });
    } catch (error) {
      throw new LlmUnavailable(
        `Ollama at ${this.options.baseUrl} could not be reached: ${String(error)}`,
      );
    }

    if (!response.ok) {
      throw new LlmUnavailable(
        `Ollama at ${this.options.baseUrl} returned HTTP ${response.status}`,
      );
    }

    const body = (await response.json()) as OllamaGenerateResponse;
    if (body.error !== undefined) throw new LlmUnavailable(`Ollama error: ${body.error}`);
    return body.response ?? '';
  }

  async complete(prompt: string, jsonSchema: JsonSchema): Promise<LlmCompletion> {
    const first = await this.generate(prompt, jsonSchema);
    const parsed = parseModelJson(first);
    if (parsed.ok) {
      return { value: parsed.value, mode: 'ollama', model: this.options.model, endpoint: this.options.baseUrl, repaired: false };
    }

    // One repair retry, per F5 spec rule 3.
    const repairPrompt = `${prompt}\n\n${REPAIR_INSTRUCTION}\nYour previous answer was:\n${first}`;
    const second = await this.generate(repairPrompt, jsonSchema);
    const retried = parseModelJson(second);
    if (retried.ok) {
      return { value: retried.value, mode: 'ollama', model: this.options.model, endpoint: this.options.baseUrl, repaired: true };
    }

    // Returned rather than thrown: the extractor owns the SchemaViolation, so
    // the same rejection path covers a malformed answer from any adapter.
    return {
      value: second,
      mode: 'ollama',
      model: this.options.model,
      endpoint: this.options.baseUrl,
      repaired: true,
    };
  }
}
