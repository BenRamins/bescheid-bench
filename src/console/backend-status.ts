import { readContextSize } from '../llm/llamacpp-discovery.ts';
import type { ResolveOptions } from '../llm/resolve.ts';
import { LLM_ADAPTER_KEYS } from '../llm/select.ts';
import { runDoctor, type DoctorReport } from '../meta/doctor.ts';

/**
 * `src/console/backend-status.ts` — OC-03.
 *
 * `GET /api/backends` answers the question a stderr line currently answers
 * and then scrolls past: did a live backend answer, or is this run quietly
 * derived from fixtures? Built entirely from `runDoctor({ write: false })`
 * (which itself calls `probeOllama`) and `discoverLlamaCpp()` — never a
 * second, parallel notion of "which adapter is configured" (PRD § The one
 * architectural rule).
 *
 * OCR has no live/fallback concept in run 1 — the repo guardrails say local
 * adapters only — so it is reported as configured only, never probed.
 */

export interface OcrBackendStatus {
  readonly adapter: string;
}

export interface LlmBackendStatus {
  /** The effective backend, after the same unrecognised-name fallback `src/llm/select.ts` applies. */
  readonly requested: string;
  /** True when a live backend was requested but the fallback to `FixtureAdapter` was taken. */
  readonly fellBack: boolean;
  readonly reachable: boolean;
  readonly baseUrl?: string | undefined;
  readonly model?: string | undefined;
  /** Only set for llama.cpp — which log file (or override, or default port) named the port. */
  readonly discoveredVia?: string | undefined;
  readonly contextTokens?: number | null | undefined;
}

export interface BackendStatusBody {
  readonly ocr: OcrBackendStatus;
  readonly llm: LlmBackendStatus;
  /** Issue 03's own required sentence, present exactly when `llm.fellBack` is true — never rendered from a second copy. */
  readonly warning: string | null;
}

/**
 * "The line that must appear" — issue 03 § The line that must appear, verbatim.
 * Lives here, once, so the API body and the panel never carry two copies that
 * could drift: `index.js` only ever assigns this string into the DOM, never
 * retypes it.
 */
export const UNMEASURED_WARNING =
  'Extraction quality is unmeasured for this run — no live backend answered, so ' +
  "FixtureAdapter is deriving answers from the generator's own labels.";

/** Mirrors `LLM_ADAPTERS[name] ?? LLM_ADAPTERS.ollama!` in `src/llm/select.ts` exactly. */
function effectiveLlmAdapter(requested: string): string {
  return LLM_ADAPTER_KEYS.includes(requested) ? requested : 'ollama';
}

/**
 * Read the answer off `runDoctor` rather than resolving a second time — R0.
 *
 * Before R0 this file discovered the llama.cpp endpoint itself, which meant two
 * modules independently deciding which backend was in the path. That was
 * survivable while there was one model to find. With two loaded at once it is
 * exactly the shape of bug R0 exists to remove: the console could report one
 * binding while the pipeline used another, and both would look right.
 * `runDoctor` now performs the resolution once and this projects its answer.
 */
async function llmStatus(
  doctor: DoctorReport,
  timeoutMs?: number,
): Promise<LlmBackendStatus> {
  const effective = effectiveLlmAdapter(doctor.llm_adapter);

  if (effective === 'fixture') {
    // Matches `selectFixtureAdapter` exactly: an explicit choice, not a fallback.
    return { requested: 'fixture', fellBack: false, reachable: false };
  }

  const extraction = doctor.roles.find((role) => role.role === 'extraction');
  if (extraction?.endpoint == null) {
    return { requested: effective, fellBack: true, reachable: false };
  }

  return {
    requested: effective,
    fellBack: false,
    reachable: true,
    baseUrl: extraction.endpoint,
    model: extraction.model,
    discoveredVia: extraction.via ?? undefined,
    // Still surfaced (OC-03 acceptance criterion 1): it is the one server-side
    // limit that can stop a *document* rather than the run, and a reader who can
    // see it next to the model name can work out for themselves that a ten-page
    // Bescheid will not fit.
    contextTokens: await readContextSize(extraction.endpoint, timeoutMs ?? 1500),
  };
}

/**
 * `resolveOptions` exists only so tests can point resolution at a stub server
 * instead of this machine's real ports — production calls this with no
 * arguments, exactly like `selectLlamaCppAdapter` does.
 */
export async function buildBackendStatus(
  resolveOptions: ResolveOptions = {},
): Promise<BackendStatusBody> {
  const doctor = await runDoctor({ write: false, resolve: resolveOptions });
  const llm = await llmStatus(doctor, resolveOptions.timeoutMs);
  return {
    ocr: { adapter: doctor.ocr_adapter },
    llm,
    warning: llm.fellBack ? UNMEASURED_WARNING : null,
  };
}
