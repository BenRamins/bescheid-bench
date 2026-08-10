import { z } from 'zod';

/**
 * OParl — real German municipal documents whose ground truth is the publisher's
 * own database. R3.
 *
 * This is the story that changes what the repo can claim. Every figure before it
 * was measured on documents this repo wrote, so `bescheid_date` precision 1.000
 * was close to a string surviving a round trip through a PDF. OParl closes that
 * without anyone labelling anything, which locked decision 1 forbids: a
 * municipality publishes each `Paper` as structured JSON **alongside the PDF
 * carrying the same values**, so the reference number, the date and the issuing
 * body are already written down by the authority that issued the document.
 * Extraction is scored against the publisher's record, not against a reading.
 *
 * **What these documents are, stated plainly.** They are `Vorlagen` and
 * `Beschlussvorlagen` — council papers. They are *not* Verwaltungsakte: no
 * Rechtsbehelfsbelehrung, no addressee, no response period, and therefore no
 * statutory deadline to derive. That is not a defect in the corpus, it is the
 * point of including it. A pipeline built for Bescheide meeting real documents
 * outside its domain and *refusing to answer* is the human-in-the-loop gate
 * working, and R3.T4 asserts exactly that. Any deadline figure computed on this
 * corpus would be measuring the refusal, which is why the DocType
 * `kommunale_vorlage` resolves to `unresolved` by construction.
 *
 * The three fields it *can* score are the three the pipeline extracts, and the
 * mapping is mechanical:
 *
 * | pipeline field | OParl source |
 * |---|---|
 * | `aktenzeichen` | `Paper.reference` |
 * | `bescheid_date` | `Paper.date` |
 * | `issuing_authority` | the `Body`'s own `name` |
 *
 * Nothing here is a judgement call, which is what makes the provenance
 * `oparl-metadata` rather than `human`. It is also not `synthetic`: this repo
 * did not write these documents and could not have.
 */

/**
 * The endpoints this run queries.
 *
 * Pinned here rather than read live from `https://dev.oparl.org/api/endpoints`.
 * The registry is where they came from and is cited below, but a corpus whose
 * membership depends on a third-party index being up on the day is not
 * reproducible — and reproducibility is the only reason any of these numbers
 * are worth printing.
 *
 * Four, so that losing one still leaves R3.T1's "at least three" satisfied.
 * `oparl.org`'s own list names Köln, Bonn and Düsseldorf as live; none of the
 * three answered in this run — Köln's documented paths 404, Bonn sits behind a
 * bot gate, Düsseldorf did not resolve — so the list below is what the registry
 * actually offers and what actually answered. That divergence is recorded in
 * the run log rather than hidden by quietly substituting endpoints.
 */
export const OPARL_ENDPOINTS: readonly OparlEndpoint[] = [
  {
    slug: 'aarbergen',
    municipality: 'Gemeinde Aarbergen',
    land: 'Hessen',
    system: 'https://rim.ekom21.de/aarbergen/webservice/oparl/v1.1/system',
  },
  {
    slug: 'aldenhoven',
    municipality: 'Gemeinde Aldenhoven',
    land: 'Nordrhein-Westfalen',
    system: 'https://ratsinfo.aldenhoven.de/webservice/oparl/v1.1/system',
  },
  {
    slug: 'kall',
    municipality: 'Gemeinde Kall',
    land: 'Nordrhein-Westfalen',
    system: 'https://sdnetrim.kdvz-frechen.de/rim4550/webservice/oparl/v1.1/system',
  },
  {
    slug: 'huertgenwald',
    municipality: 'Gemeinde Hürtgenwald',
    land: 'Nordrhein-Westfalen',
    system: 'https://sdnetrim.kdvz-frechen.de/rim4220/webservice/oparl/v1.1/system',
  },
];

/** Where the endpoint list came from, cited in `BENCHMARKS.md`. */
export const OPARL_REGISTRY = 'https://dev.oparl.org/api/endpoints';

export interface OparlEndpoint {
  /** Short, filesystem-safe, and the first segment of every `doc_id` from here. */
  readonly slug: string;
  /** As the registry names it — checked against the body's own `name` on fetch. */
  readonly municipality: string;
  readonly land: string;
  readonly system: string;
}

/* ── The subset of the OParl schema this repo reads ────────────────────────── */

const OparlFileSchema = z.object({
  id: z.string().optional(),
  mimeType: z.string().optional(),
  accessUrl: z.string().optional(),
  downloadUrl: z.string().optional(),
  name: z.string().optional(),
});

export const OparlPaperSchema = z.object({
  id: z.string(),
  name: z.string().optional(),
  /** The authority's own file number. Becomes `aktenzeichen`. */
  reference: z.string().optional(),
  /** ISO date. Becomes `bescheid_date`. */
  date: z.string().optional(),
  paperType: z.string().optional(),
  mainFile: OparlFileSchema.optional(),
  deleted: z.boolean().optional(),
});

export const OparlListSchema = z.object({
  data: z.array(z.unknown()).optional(),
  links: z
    .object({ next: z.string().optional(), last: z.string().optional() })
    .optional(),
});

const OparlSystemSchema = z.object({
  body: z.union([z.string(), z.array(z.string())]).optional(),
});

const OparlBodySchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
  paper: z.string().optional(),
});

export type OparlPaper = z.infer<typeof OparlPaperSchema>;

/* ── Ground truth, derived mechanically ───────────────────────────────────── */

export interface OparlGroundTruth {
  /** The publisher's own reference, verbatim. */
  readonly aktenzeichen: string | null;
  /** ISO `YYYY-MM-DD`, verbatim from `Paper.date`. */
  readonly bescheid_date: string | null;
  /** The `Body`'s own `name`, verbatim. */
  readonly issuing_authority: string | null;
}

/**
 * Read the three values off a Paper. Never infers, never normalises, never
 * repairs.
 *
 * A value the publisher did not write is `null` and is counted as missing by
 * R3.T3's coverage check. Cleaning one up here — trimming a stray suffix,
 * reformatting a date — would be this repo deciding what the ground truth
 * *should* say, which is labelling under another name.
 */
export function groundTruthFor(paper: OparlPaper, bodyName: string | null): OparlGroundTruth {
  const reference = paper.reference?.trim();
  const date = paper.date?.trim();
  return {
    aktenzeichen: reference !== undefined && reference !== '' ? reference : null,
    // Only an unambiguous ISO date. OParl's own schema says `date`, and a value
    // that is not one is a publisher quirk this repo does not get to guess at.
    bescheid_date: date !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : null,
    issuing_authority: bodyName !== null && bodyName.trim() !== '' ? bodyName.trim() : null,
  };
}

/** A Paper is usable when it has a PDF to read and at least one value to score. */
export function isUsable(paper: OparlPaper, truth: OparlGroundTruth): boolean {
  if (paper.deleted === true) return false;
  const file = paper.mainFile;
  if (file?.accessUrl === undefined || file.accessUrl === '') return false;
  if (!/pdf/i.test(file.mimeType ?? '')) return false;
  return truth.aktenzeichen !== null || truth.bescheid_date !== null;
}

/* ── Coverage honesty — R3.T3 ─────────────────────────────────────────────── */

export const OPARL_FIELDS = ['issuing_authority', 'aktenzeichen', 'bescheid_date'] as const;
export type OparlField = (typeof OPARL_FIELDS)[number];

/**
 * The share of fetched Papers a field must be populated on to be scored at all.
 *
 * Below this the field is dropped from the arm and the reason recorded. The
 * alternative — reporting precision over the 30% of documents that happen to
 * carry a value — is a figure computed on a sample selected *by the publisher's
 * own record-keeping habits*, which is exactly the kind of number that looks
 * fine and means nothing.
 */
export const MIN_FIELD_COVERAGE = 0.6;

export interface FieldCoverage {
  readonly field: OparlField;
  readonly populated: number;
  readonly total: number;
  readonly share: number;
  readonly kept: boolean;
}

export function coverageOf(truths: readonly OparlGroundTruth[]): FieldCoverage[] {
  return OPARL_FIELDS.map((field) => {
    const populated = truths.filter((truth) => truth[field] !== null).length;
    const share = truths.length === 0 ? 0 : populated / truths.length;
    return {
      field,
      populated,
      total: truths.length,
      share,
      kept: truths.length > 0 && share >= MIN_FIELD_COVERAGE,
    };
  });
}

/** The fields this arm may report on. Everything else is dropped and named. */
export function keptFields(coverage: readonly FieldCoverage[]): OparlField[] {
  return coverage.filter((row) => row.kept).map((row) => row.field);
}

export function droppedFields(coverage: readonly FieldCoverage[]): FieldCoverage[] {
  return coverage.filter((row) => !row.kept);
}

/* ── Fetching ─────────────────────────────────────────────────────────────── */

export interface OparlFetchOptions {
  fetchImpl?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
  /** Stop after this many usable Papers per endpoint. */
  perEndpoint?: number | undefined;
  /** Bound the paging so an endpoint with 156 pages cannot run forever. */
  maxPages?: number | undefined;
}

const USER_AGENT = 'bescheid-bench/2 (research; local evaluation harness)';

async function getJson(
  url: string,
  options: OparlFetchOptions,
): Promise<Record<string, unknown>> {
  const doFetch = options.fetchImpl ?? fetch;
  const response = await doFetch(url, {
    signal: AbortSignal.timeout(options.timeoutMs ?? 30_000),
    headers: { accept: 'application/json', 'user-agent': USER_AGENT },
  });
  if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
  return (await response.json()) as Record<string, unknown>;
}

export interface OparlBodyRef {
  readonly name: string | null;
  readonly paperList: string;
}

/** system → body → the paper list URL, following OParl's own links. */
export async function resolveBody(
  endpoint: OparlEndpoint,
  options: OparlFetchOptions = {},
): Promise<OparlBodyRef> {
  const system = OparlSystemSchema.parse(await getJson(endpoint.system, options));
  const bodyUrl = typeof system.body === 'string' ? system.body : system.body?.[0];
  if (bodyUrl === undefined) throw new Error(`${endpoint.system} names no body`);

  const raw = await getJson(bodyUrl, options);
  // A body URL may answer with the object itself or with a one-element list.
  const candidate = Array.isArray(raw.data) ? (raw.data[0] as unknown) : raw;
  const body = OparlBodySchema.parse(candidate);
  if (body.paper === undefined) throw new Error(`${bodyUrl} names no paper list`);

  return { name: body.name ?? null, paperList: body.paper };
}

export interface OparlCandidate {
  readonly endpoint: OparlEndpoint;
  readonly paper: OparlPaper;
  readonly truth: OparlGroundTruth;
  readonly bodyName: string | null;
  readonly pdfUrl: string;
}

/**
 * Walk one endpoint's paper list, newest page first, collecting usable Papers.
 *
 * Bounded on both axes — pages and results — because these are live public
 * services being read by a local evaluation harness, and a fetcher that walks
 * 156 pages of someone's council archive to find twenty documents is rude
 * whatever the robots file says.
 */
export async function collectFromEndpoint(
  endpoint: OparlEndpoint,
  options: OparlFetchOptions = {},
): Promise<OparlCandidate[]> {
  const want = options.perEndpoint ?? 10;
  const maxPages = options.maxPages ?? 5;

  const body = await resolveBody(endpoint, options);
  const found: OparlCandidate[] = [];
  let url: string | undefined = body.paperList;

  for (let page = 0; page < maxPages && url !== undefined && found.length < want; page++) {
    const list = OparlListSchema.parse(await getJson(url, options));
    for (const row of list.data ?? []) {
      const parsed = OparlPaperSchema.safeParse(row);
      if (!parsed.success) continue;
      const paper = parsed.data;
      const truth = groundTruthFor(paper, body.name);
      if (!isUsable(paper, truth)) continue;
      found.push({
        endpoint,
        paper,
        truth,
        bodyName: body.name,
        pdfUrl: paper.mainFile!.accessUrl!,
      });
      if (found.length >= want) break;
    }
    url = list.links?.next;
  }

  return found;
}

/**
 * A stable, filesystem-safe id for one Paper.
 *
 * Derived from the endpoint slug and the Paper's own numeric id rather than from
 * a counter, so re-running the fetcher produces the same ids and R3.T1's "a
 * re-run fetches nothing new" holds. The split is assigned from this string, so
 * an unstable id would silently move documents between dev and test.
 */
export function oparlDocId(endpoint: OparlEndpoint, paper: OparlPaper): string {
  const tail = paper.id.split('/').filter((part) => part !== '').pop() ?? '0';
  return `oparl-${endpoint.slug}-${tail.replace(/[^a-zA-Z0-9]/g, '')}`;
}
