import { mkdirSync, writeFileSync } from 'node:fs';
import {
  inspectBackends,
  type EndpointStatus,
  type ResolveOptions,
  type RoleRequest,
} from '../llm/resolve.ts';
import { resolveConfig } from './config.ts';
import {
  PREFLIGHT_DEFAULTS,
  PREFLIGHT_KEYS,
  PREFLIGHT_OPTIONAL,
  envPath,
  readEnvFile,
  resolvePreflight,
  serialiseDotenv,
} from './env.ts';

/** One endpoint as `doctor` reports it — R0.T4. */
export interface BackendReport {
  base_url: string;
  /** How this endpoint entered the candidate list. */
  via: string;
  status: EndpointStatus;
  /** Every model id the endpoint reports. */
  models: string[];
  /** The subset it says it is actually serving. */
  serving: string[];
  /** Which adapter roles bound here — empty for an endpoint nothing bound to. */
  bound_by: string[];
  detail?: string;
}

export interface RoleReport {
  role: string;
  model: string;
  endpoint: string | null;
  via: string | null;
  error: string | null;
}

export interface DoctorReport {
  ocr_adapter: string;
  llm_adapter: string;
  /**
   * The backend actually in the path — R1.T4.
   *
   * `ollama_reachable` used to be printed unconditionally, and read as a failure
   * on every run: the adapter has been `llamacpp` for some time and Ollama was
   * never started. A reachability field now describes the backend in use, and
   * the Ollama one appears only when Ollama is the backend.
   */
  llm_backend: string;
  llm_reachable: boolean;
  ollama_reachable?: boolean;
  /** Whether the human-held key is present. Never the key itself. */
  llm_api_key_present: boolean;
  ocr_vlm_transport: string;
  roles: RoleReport[];
  backends: BackendReport[];
  data_dir: string;
  /** Where `manifest.json` and `golden/` are read and written — R4. */
  ground_truth_dir: string;
  gate_threshold: number;
  pipeline_concurrency: number;
  /** Keys that were absent and have just been written with their default. */
  healed: string[];
  env_file: string;
}

/**
 * Probe an Ollama base URL. Unreachable is a normal outcome, not an error:
 * F5.S1's fallback carries the run on recorded fixtures.
 *
 * Kept after R0 retired the `OLLAMA_*` preflight pair, because the transport
 * itself was not retired — `OCR_VLM_TRANSPORT=ollama` sends page images to
 * Ollama's native `POST /api/chat`, and this is still how you ask whether
 * anything is there.
 */
export async function probeOllama(baseUrl: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const response = await fetch(new URL('/api/tags', baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export interface DoctorOptions {
  write?: boolean | undefined;
  /** Injected by the tests so the suite never probes this machine's real ports. */
  resolve?: ResolveOptions | undefined;
}

/**
 * Read `.env`, write back any missing self-healable value, create `$DATA_DIR`,
 * enumerate every local backend, and report the resolved configuration.
 * Never asks for anything, and never fails over a backend that is not running.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const write = options.write ?? true;
  const fileValues = readEnvFile();
  const healed = PREFLIGHT_KEYS.filter(
    (key) =>
      !PREFLIGHT_OPTIONAL.has(key) && (fileValues[key] === undefined || fileValues[key] === ''),
  );

  const merged = { ...fileValues };
  for (const key of healed) merged[key] = PREFLIGHT_DEFAULTS[key];

  if (write && healed.length > 0) {
    writeFileSync(envPath, serialiseDotenv(resolvePreflight(merged, {})), 'utf8');
  }

  const config = resolveConfig(merged);
  mkdirSync(config.dataDir, { recursive: true });

  const requests: RoleRequest[] = [
    {
      role: 'extraction',
      setting: 'EXTRACTION_MODEL',
      modelId: config.extractionModel,
      baseUrl: config.llmBaseUrl,
      apiKey: config.llmApiKey,
    },
    {
      role: 'ocr-vlm',
      setting: 'OCR_VLM_MODEL',
      modelId: config.ocrVlmModel,
      baseUrl: config.ocrVlmBaseUrl,
      apiKey: config.ocrVlmApiKey,
    },
  ];

  const inspection = await inspectBackends(requests, options.resolve ?? {});
  const boundBy = new Map<string, string[]>();
  for (const binding of inspection.bindings) {
    if (binding.baseUrl === null) continue;
    boundBy.set(binding.baseUrl, [...(boundBy.get(binding.baseUrl) ?? []), binding.role]);
  }

  const backends: BackendReport[] = inspection.probes.map((probe) => ({
    base_url: probe.baseUrl,
    via: probe.via,
    status: probe.status,
    models: probe.models.map((m) => m.id),
    serving: probe.models.filter((m) => m.loaded !== false).map((m) => m.id),
    bound_by: boundBy.get(probe.baseUrl) ?? [],
    ...(probe.detail === undefined ? {} : { detail: probe.detail }),
  }));

  const extraction = inspection.bindings.find((binding) => binding.role === 'extraction');
  const report: DoctorReport = {
    ocr_adapter: config.ocrAdapter,
    llm_adapter: config.llmAdapter,
    llm_backend: config.llmAdapter,
    llm_reachable: extraction?.baseUrl !== null && extraction?.baseUrl !== undefined,
    llm_api_key_present: config.llmApiKey !== '',
    ocr_vlm_transport: config.ocrVlmTransport,
    roles: inspection.bindings.map((binding) => ({
      role: binding.role,
      model: binding.modelId,
      endpoint: binding.baseUrl,
      via: binding.via,
      error: binding.error,
    })),
    backends,
    data_dir: config.dataDir,
    ground_truth_dir: config.groundTruthDir,
    gate_threshold: config.gateThreshold,
    pipeline_concurrency: config.pipelineConcurrency,
    healed,
    env_file: envPath,
  };

  // Only when Ollama is the backend in the path. Printing it otherwise is what
  // made every run look like a failed one — R1.T4.
  if (config.llmAdapter === 'ollama' && config.llmBaseUrl !== '') {
    report.ollama_reachable = await probeOllama(config.llmBaseUrl);
  }

  return report;
}
