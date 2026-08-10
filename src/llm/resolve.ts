import { candidatePorts, UNSLOTH_LOG_DIR } from './llamacpp-discovery.ts';

/**
 * Binding an adapter to a backend by the *model id it reports*, never by port —
 * R0.
 *
 * Run 1 found its backend by scanning Unsloth Studio's log directory for the
 * newest `llama-server` launch and taking whatever answered. That works when one
 * model is loaded. It is silently wrong the moment two are, and two are the
 * normal case here: `unsloth run <model-id>` *adds* a server rather than
 * replacing one, so an extraction model and a vision model sit on separate,
 * incrementally-assigned ports at the same time. Newest-first then means the
 * extraction pipeline binds whichever model was started last — a page image sent
 * to a text model, or German prose sent to an OCR model. Neither fails loudly.
 * Both produce numbers that look real.
 *
 * What is stable is the model id. Every backend in this project's path —
 * Unsloth Studio, `llama-server` and Ollama — answers `GET /v1/models` with an
 * OpenAI-shaped listing, so the resolution is: enumerate every candidate, read
 * the ids each one reports, and let each adapter bind to the endpoint carrying
 * *its own* configured id.
 *
 * Three things the live backends taught this module, recorded here because none
 * of them is guessable from the vendor documentation:
 *
 * 1. **Studio's API is authenticated; the servers behind it are not.** The
 *    Studio ports (8888–8890 observed) return `{"error":{"message":"Not
 *    authenticated"}}` with HTTP 401 to an unauthenticated `GET /v1/models`, and
 *    accept `Authorization: Bearer sk-unsloth-…`. The `llama-server` processes
 *    Studio spawns listen on their own high ports with no auth at all. A 401 is
 *    therefore a *configuration* failure — a missing or rejected key — and never
 *    evidence that a backend is absent. Reporting it as absent is what would
 *    turn every inference story in this run into a silent no-op.
 * 2. **Studio's listing is machine-wide, not per-port.** Each Studio port lists
 *    *every* model it knows about and marks the one it is actually serving with
 *    `loaded: true`. Presence alone therefore means nothing; a candidate serves
 *    a model only when it lists it and does not say `loaded: false`.
 * 3. **Enumerating is not invoking.** A Studio port that enumerates in
 *    milliseconds may not complete a chat request at all. The raw `llama-server`
 *    ports do, which is why discovery still reads the log directory: it is the
 *    only way to find them.
 *
 * When neither candidate list resolves to exactly one endpoint, this module
 * raises. It never picks. A wrong binding is invisible downstream, and the whole
 * product of this repo is that its numbers can be trusted.
 */

/** One model id as an endpoint reports it, with whether that endpoint serves it. */
export interface ModelListing {
  readonly id: string;
  /**
   * `true` / `false` where the backend says so (Studio), `null` where the
   * listing carries no such field (`llama-server`, Ollama) and every id listed
   * is by definition the one being served.
   */
  readonly loaded: boolean | null;
}

export type EndpointStatus = 'ok' | 'unreachable' | 'auth_rejected' | 'unusable';

export interface EndpointProbe {
  readonly baseUrl: string;
  /** How this candidate entered the list, for the operator reading a run log. */
  readonly via: string;
  readonly status: EndpointStatus;
  readonly models: readonly ModelListing[];
  /** Present when `status` is not `ok`. */
  readonly detail?: string | undefined;
}

export interface ResolvedBackend {
  readonly baseUrl: string;
  readonly modelId: string;
  readonly via: string;
  /** The key this endpoint was reached with, if any — adapters resend it. */
  readonly apiKey?: string | undefined;
}

/** No endpoint reports the configured model id. Lists everything probed and everything found. */
export class BackendNotFound extends Error {
  override readonly name = 'BackendNotFound';

  constructor(
    readonly modelId: string,
    readonly probed: readonly EndpointProbe[],
  ) {
    const found = [...new Set(probed.flatMap((p) => p.models.map((m) => m.id)))];
    const describe = (p: EndpointProbe): string => {
      const detail = p.detail === undefined ? '' : `: ${p.detail}`;
      return `${p.baseUrl} [${p.status}${detail}]`;
    };
    super(
      `no endpoint serves model "${modelId}". Probed ${probed.length} endpoint(s): ` +
        probed.map(describe).join(', ') +
        `. Model ids found: ${found.length === 0 ? '(none)' : found.join(', ')}`,
    );
  }
}

/**
 * Two or more endpoints serve the same model id.
 *
 * Deliberately not resolved by a tie-break. Picking the newest would be right
 * most of the time, and the times it is wrong are exactly the times nothing
 * downstream would notice. Naming the endpoints and stopping is the honest
 * answer; pinning `LLM_BASE_URL` or `OCR_VLM_BASE_URL` is the operator's.
 */
export class BackendAmbiguous extends Error {
  override readonly name = 'BackendAmbiguous';

  constructor(
    readonly modelId: string,
    readonly endpoints: readonly string[],
  ) {
    super(
      `model "${modelId}" is served by ${endpoints.length} endpoints at once ` +
        `(${endpoints.join(', ')}). Refusing to pick one — set LLM_BASE_URL or ` +
        `OCR_VLM_BASE_URL to the endpoint this run should use.`,
    );
  }
}

/** A backend answered 401. A missing or rejected key, never an absent backend. */
export class BackendAuthRejected extends Error {
  override readonly name = 'BackendAuthRejected';

  constructor(
    readonly baseUrl: string,
    readonly keyPresent: boolean,
  ) {
    super(
      `${baseUrl} rejected the request with HTTP 401. ` +
        (keyPresent
          ? 'The configured API key was not accepted — mint a fresh one in Unsloth Studio under Settings → API and set LLM_API_KEY.'
          : 'No API key is configured. Set LLM_API_KEY (Unsloth Studio → Settings → API; `unsloth run` also prints it).'),
    );
  }
}

/**
 * A payload was about to be sent to a model of the wrong class — R0.T9.
 *
 * An image to a text model and German prose to an OCR model both come back with
 * *something*, and neither answer is checkable without knowing which model was
 * asked. This is the guard that makes that class of mistake loud.
 */
export class WrongModelLoaded extends Error {
  override readonly name = 'WrongModelLoaded';

  constructor(
    readonly expected: string,
    readonly actual: string,
    readonly baseUrl: string,
  ) {
    super(
      `${baseUrl} is serving "${actual}" but this call requires "${expected}". ` +
        'Refusing to send the payload.',
    );
  }
}

export interface Candidate {
  readonly baseUrl: string;
  readonly via: string;
}

/**
 * Where to look when nothing is configured and no Unsloth log names a port.
 *
 * Unsloth Studio documents 8888 and assigns upward from there as servers are
 * added, so the range rather than the single documented default. 11434 is
 * Ollama's, 8080 llama.cpp's own.
 */
export const DEFAULT_LOCAL_PORTS: readonly number[] = [
  8888, 8889, 8890, 8891, 8892, 8893, 8894, 8895, 8896, 8897, 8898, 8899, 8900, 11434, 8080,
];

export interface ResolveOptions {
  /** Overrides the whole candidate search. Injected by the tests. */
  candidates?: readonly Candidate[] | undefined;
  /** `LLM_BASE_URL` / `OCR_VLM_BASE_URL` — the role's own pinned endpoint. */
  preferredBaseUrl?: string | undefined;
  /** Other roles' pinned endpoints, folded into the candidate list. */
  otherBaseUrls?: readonly string[] | undefined;
  apiKey?: string | undefined;
  timeoutMs?: number | undefined;
  fetchImpl?: typeof fetch | undefined;
  /** Unsloth log directory for port discovery. Injected by the tests. */
  logDir?: string | undefined;
  defaultPorts?: readonly number[] | undefined;
}

interface OpenAiModelList {
  data?: { id?: unknown; loaded?: unknown }[];
}

function listingsFrom(body: OpenAiModelList): ModelListing[] {
  const rows = Array.isArray(body.data) ? body.data : [];
  const out: ModelListing[] = [];
  for (const row of rows) {
    if (typeof row?.id !== 'string' || row.id === '') continue;
    out.push({ id: row.id, loaded: typeof row.loaded === 'boolean' ? row.loaded : null });
  }
  return out;
}

/**
 * Ask one candidate what it serves.
 *
 * Every outcome is a value. `unreachable` is ordinary — most of
 * `DEFAULT_LOCAL_PORTS` is nothing on any given machine — and `auth_rejected` is
 * kept distinct from it precisely because collapsing the two is the mistake this
 * story exists to prevent.
 */
export async function probeEndpoint(
  candidate: Candidate,
  options: ResolveOptions = {},
): Promise<EndpointProbe> {
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2000;
  const headers: Record<string, string> =
    options.apiKey === undefined || options.apiKey === ''
      ? {}
      : { Authorization: `Bearer ${options.apiKey}` };

  let response: Response;
  try {
    response = await doFetch(new URL('/v1/models', candidate.baseUrl), {
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return {
      ...candidate,
      status: 'unreachable',
      models: [],
      detail: (error as Error).message,
    };
  }

  if (response.status === 401 || response.status === 403) {
    return { ...candidate, status: 'auth_rejected', models: [], detail: `HTTP ${response.status}` };
  }
  if (!response.ok) {
    return { ...candidate, status: 'unusable', models: [], detail: `HTTP ${response.status}` };
  }

  let body: OpenAiModelList;
  try {
    body = (await response.json()) as OpenAiModelList;
  } catch (error) {
    return { ...candidate, status: 'unusable', models: [], detail: (error as Error).message };
  }

  return { ...candidate, status: 'ok', models: listingsFrom(body) };
}

/**
 * The candidate list — R0.T1's fallback chain, with one repair.
 *
 * The chain is "configured, else discovered, else the known local defaults". The
 * repair is that a *partly* configured setup — `OCR_VLM_BASE_URL` pinned,
 * `LLM_BASE_URL` left to discovery, which is exactly how this run is set up —
 * must not strand the unpinned role with a one-entry candidate list belonging to
 * the other one. So pinned URLs are folded in rather than replacing the search,
 * and only a fully-pinned pair short-circuits it.
 */
export function candidateEndpoints(options: ResolveOptions = {}): Candidate[] {
  if (options.candidates !== undefined) return [...options.candidates];

  const pinned: Candidate[] = [];
  const seen = new Set<string>();
  const add = (baseUrl: string, via: string): void => {
    const key = baseUrl.replace(/\/$/, '');
    if (baseUrl === '' || seen.has(key)) return;
    seen.add(key);
    pinned.push({ baseUrl, via });
  };

  if (options.preferredBaseUrl !== undefined) add(options.preferredBaseUrl, 'configured base URL');
  for (const other of options.otherBaseUrls ?? []) add(other, "another role's configured base URL");

  const discovered: Candidate[] = [];
  for (const port of candidatePorts(options.logDir ?? UNSLOTH_LOG_DIR)) {
    const baseUrl = `http://127.0.0.1:${port.port}`;
    if (seen.has(baseUrl)) continue;
    seen.add(baseUrl);
    discovered.push({ baseUrl, via: port.source });
  }
  if (discovered.length > 0) return [...pinned, ...discovered];

  const defaults: Candidate[] = [];
  for (const port of options.defaultPorts ?? DEFAULT_LOCAL_PORTS) {
    const baseUrl = `http://127.0.0.1:${port}`;
    if (seen.has(baseUrl)) continue;
    seen.add(baseUrl);
    defaults.push({ baseUrl, via: `known local default port ${port}` });
  }
  return [...pinned, ...defaults];
}

/** An endpoint serves a model when it lists it and does not say otherwise. */
export function serves(probe: EndpointProbe, modelId: string): boolean {
  return probe.models.some((m) => m.id === modelId && m.loaded !== false);
}

/** Probe every candidate. Concurrent: most of a default list is nothing at all. */
export async function enumerateBackends(
  options: ResolveOptions = {},
): Promise<EndpointProbe[]> {
  const candidates = candidateEndpoints(options);
  return Promise.all(candidates.map((candidate) => probeEndpoint(candidate, options)));
}

/**
 * Bind one model id to one endpoint.
 *
 * A pinned base URL that reports the model is authoritative for its role and
 * ends the search — the operator named it, and an endpoint elsewhere serving the
 * same id is not a competing answer. A pinned URL that has *moved* (unreachable,
 * or reachable but no longer serving that id) falls through to the search rather
 * than failing, because the ports here are reassigned on every restart and a
 * stale pin is the expected state, not an error. Only a 401 stops the fall-
 * through: an endpoint that refuses to say what it serves has not told us it
 * does not serve this model.
 */
export async function resolveBackend(
  modelId: string,
  options: ResolveOptions = {},
): Promise<ResolvedBackend> {
  const probes: EndpointProbe[] = [];

  const pinned = options.preferredBaseUrl;
  if (pinned !== undefined && pinned !== '' && options.candidates === undefined) {
    const probe = await probeEndpoint({ baseUrl: pinned, via: 'configured base URL' }, options);
    probes.push(probe);
    if (probe.status === 'auth_rejected') {
      throw new BackendAuthRejected(pinned, options.apiKey !== undefined && options.apiKey !== '');
    }
    if (serves(probe, modelId)) {
      return { baseUrl: pinned, modelId, via: probe.via, apiKey: options.apiKey };
    }
  }

  // The pin was already probed above; re-probing it only doubles the wait.
  const searched = await enumerateBackends({ ...options, preferredBaseUrl: undefined });
  for (const probe of searched) {
    if (!probes.some((seen) => seen.baseUrl === probe.baseUrl)) probes.push(probe);
  }

  const matches = probes.filter((probe) => serves(probe, modelId));
  if (matches.length === 1) {
    const only = matches[0]!;
    return { baseUrl: only.baseUrl, modelId, via: only.via, apiKey: options.apiKey };
  }
  if (matches.length > 1) {
    throw new BackendAmbiguous(
      modelId,
      matches.map((m) => m.baseUrl),
    );
  }

  // Nothing serves it. A 401 anywhere is the likeliest reason and deserves its
  // own error rather than being buried in a list of endpoints.
  const rejected = probes.find((probe) => probe.status === 'auth_rejected');
  if (rejected !== undefined) {
    throw new BackendAuthRejected(
      rejected.baseUrl,
      options.apiKey !== undefined && options.apiKey !== '',
    );
  }
  throw new BackendNotFound(modelId, probes);
}

/**
 * No model id was configured for a role and more than one is loaded.
 *
 * Run 1 could leave the extraction model unnamed because exactly one model was
 * ever up, and "whichever one is loaded" was a complete answer. It stops being
 * one the moment `unsloth run` adds a second server, so the empty value now
 * resolves only while it is still unambiguous and says what to set otherwise.
 */
export class ModelUnspecified extends Error {
  override readonly name = 'ModelUnspecified';

  constructor(
    readonly role: string,
    readonly setting: string,
    readonly found: readonly string[],
  ) {
    super(
      found.length === 0
        ? `${setting} is not set and no local backend is serving a model. ` +
            `Start one (Unsloth Studio, llama-server or Ollama) or set ${setting}.`
        : `${setting} is not set and ${found.length} models are loaded (${found.join(', ')}). ` +
            `Set ${setting} to the one the ${role} adapter should use.`,
    );
  }
}

/**
 * Bind a role whose model id may be unset.
 *
 * The empty value is not a default in disguise — it is "ask the machine", and it
 * answers only while the answer is unique.
 */
export async function resolveRole(
  role: string,
  setting: string,
  modelId: string,
  options: ResolveOptions = {},
): Promise<ResolvedBackend> {
  if (modelId !== '') return resolveBackend(modelId, options);

  const probes = await enumerateBackends(options);
  const served = new Set<string>();
  for (const probe of probes) {
    for (const model of probe.models) if (model.loaded !== false) served.add(model.id);
  }
  if (served.size !== 1) throw new ModelUnspecified(role, setting, [...served]);
  return resolveBackend([...served][0]!, { ...options, candidates: probes });
}

export interface RoleRequest {
  readonly role: string;
  readonly setting: string;
  readonly modelId: string;
  readonly baseUrl: string;
  readonly apiKey: string;
}

export interface RoleBinding {
  readonly role: string;
  readonly modelId: string;
  readonly baseUrl: string | null;
  readonly via: string | null;
  /** The named failure, when the role could not be bound. Never a silent null. */
  readonly error: string | null;
}

export interface BackendInspection {
  readonly probes: readonly EndpointProbe[];
  readonly bindings: readonly RoleBinding[];
}

/**
 * Every endpoint probed, what each reports, and which role bound to which —
 * R0.T4.
 *
 * `pnpm run doctor` prints this verbatim. It is the one place an operator can
 * see the thing that used to be invisible: two servers up, two model ids, and
 * which adapter went where. A failure to bind is reported as a named error
 * inside the binding rather than raised, because `doctor` diagnoses a machine
 * and must still print the other half when one half is broken.
 */
export async function inspectBackends(
  requests: readonly RoleRequest[],
  options: ResolveOptions = {},
): Promise<BackendInspection> {
  const probes = new Map<string, EndpointProbe>();
  const bindings: RoleBinding[] = [];

  for (const request of requests) {
    const roleOptions: ResolveOptions = {
      ...options,
      preferredBaseUrl: request.baseUrl === '' ? undefined : request.baseUrl,
      otherBaseUrls: requests
        .filter((other) => other !== request && other.baseUrl !== '')
        .map((other) => other.baseUrl),
      apiKey: request.apiKey === '' ? undefined : request.apiKey,
    };

    for (const probe of await enumerateBackends(roleOptions)) {
      if (!probes.has(probe.baseUrl)) probes.set(probe.baseUrl, probe);
    }

    try {
      const bound = await resolveRole(
        request.role,
        request.setting,
        request.modelId,
        roleOptions,
      );
      bindings.push({
        role: request.role,
        modelId: bound.modelId,
        baseUrl: bound.baseUrl,
        via: bound.via,
        error: null,
      });
    } catch (error) {
      bindings.push({
        role: request.role,
        modelId: request.modelId,
        baseUrl: null,
        via: null,
        error: `${(error as Error).name}: ${(error as Error).message}`,
      });
    }
  }

  return { probes: [...probes.values()], bindings };
}

/**
 * Re-read what an endpoint is serving, immediately before a call — R0.T9.
 *
 * `resolveBackend` binds once per process; a Studio restart between binding and
 * calling would move a model out from under that binding without anything
 * noticing. This is the check that turns "the port answered" into "the port is
 * serving the model this payload is for".
 */
export async function assertEndpointServes(
  baseUrl: string,
  modelId: string,
  options: ResolveOptions = {},
): Promise<void> {
  const probe = await probeEndpoint({ baseUrl, via: 'pre-call assertion' }, options);
  if (probe.status === 'auth_rejected') {
    throw new BackendAuthRejected(baseUrl, options.apiKey !== undefined && options.apiKey !== '');
  }
  if (serves(probe, modelId)) return;
  const actual = probe.models.find((m) => m.loaded === true)?.id ?? probe.models[0]?.id;
  throw new WrongModelLoaded(
    modelId,
    actual ?? `(nothing — endpoint ${probe.status})`,
    baseUrl,
  );
}
