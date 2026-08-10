import { labelsById, readLabels } from '../golden/labels.ts';
import { toGerman } from '../rules/dates.ts';
import { docIdFor, planCorpus, type PlannedDocument } from './content.ts';
import { renderDocument } from './render.ts';

/**
 * The capability probe (F2.S2.T3) — what replaces the human OCR spike.
 *
 * The question a spike would answer: *does damaging a document cost us anything
 * measurable, and does the gate notice?* If the degraded tier scores the same as
 * the clean tier, either the damage is cosmetic or the pipeline is not reading
 * the pixels, and the whole degraded-tier exercise is theatre.
 *
 * Two matches are computed and **both are always reported**:
 *
 *  - `meanFieldMatch` — character-level match of the three *ground-truth values*
 *    (`golden/labels.jsonl`) against the OCR text. This is the assertion. In
 *    this project "ground truth" means the golden labels everywhere it appears,
 *    and this is what an OCR spike is actually for: did the values that matter
 *    survive?
 *  - `meanPageMatch` — character-level match of the whole page against the text
 *    the generator wrote. Reported alongside because it is the weaker number and
 *    must not be quietly dropped: damage concentrated in a ~40-character
 *    letterhead is diluted to near-invisibility across 1000 characters of body
 *    prose. Both measurements are recorded in the run log.
 *
 * OCR and the gate are injected rather than imported, so the scoring is testable
 * independently of the adapter that feeds it.
 */

export interface ProbeInputs {
  /** The text OCR recovered for a document, or `''` when it recovered nothing. */
  ocrText(docId: string): Promise<string>;
  /** The gate decision for a document. */
  gateDecision(docId: string): Promise<'auto' | 'needs_review'>;
}

/** The values a labeller would have written down, as they appear on the page. */
export interface GroundTruthValues {
  issuing_authority: string;
  aktenzeichen: string;
  /** German rendering, because that is how the date is printed. */
  bescheid_date: string;
}

export interface TierScore {
  tier: 'clean' | 'degraded';
  documents: number;
  /** Mean match of the three ground-truth values, 0..1. */
  meanFieldMatch: number;
  /** Mean match of the whole page against the generator's text, 0..1. */
  meanPageMatch: number;
}

export interface ProbeResult {
  clean: TierScore;
  degraded: TierScore;
  /** Percentage points by which the degraded tier trails on ground-truth values. */
  gapPoints: number;
  /** The same, measured over the whole page. Always reported. */
  pageGapPoints: number;
  degradedNeedingReview: number;
}

/** Levenshtein distance, iterative with a single row of state. */
export function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = new Array<number>(b.length + 1);
    current[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const substitution = previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(current[j - 1]! + 1, previous[j]! + 1, substitution);
    }
    previous = current;
  }
  return previous[b.length]!;
}

const collapse = (value: string): string => value.replace(/\s+/g, ' ').trim();

/**
 * Levenshtein distance restricted to a diagonal band of half-width `k`:
 * cell `(i, j)` is only computed when `|i - j| <= k`. Returns the *exact*
 * distance when it is `<= k` — a well-known property of edit distance is
 * that some optimal alignment path never strays more than `d` steps off the
 * diagonal, so a band of width `d` always finds it. Restricting the search
 * space can only raise the computed minimum, never lower it, so when the
 * band is too narrow this returns some value `> k` (not necessarily the true
 * distance) rather than an underestimate — sufficient for a caller that only
 * wants to know "the truth is at most k, or it isn't", never a false 1-in-k.
 */
function bandedEditDistance(a: string, b: string, k: number): number {
  const n = a.length;
  const m = b.length;
  const ABOVE_BAND = k + 1;
  // Row `i`'s cell for column `j` lives at offset `p = j - i + k` in a
  // `2k + 1`-wide array — width proportional to the band, not to `m`. A
  // full-width (`m + 1`) row here would make every row's allocation alone
  // O(m) regardless of `k`, silently erasing the whole point of banding.
  const width = 2 * k + 1;
  const at = (row: readonly number[], p: number): number =>
    p >= 0 && p < width ? row[p]! : ABOVE_BAND;

  // Row 0: distance from an empty a-prefix to b[0..j) is j, for j in the band.
  let previous = new Array<number>(width).fill(ABOVE_BAND);
  for (let j = 0; j <= Math.min(m, k); j++) previous[j + k] = j;

  for (let i = 1; i <= n; i++) {
    const current = new Array<number>(width).fill(ABOVE_BAND);
    const jLo = Math.max(0, i - k);
    const jHi = Math.min(m, i + k);
    for (let j = jLo; j <= jHi; j++) {
      const p = j - i + k;
      if (j === 0) {
        current[p] = i;
        continue;
      }
      // Diagonal (substitution) keeps the same offset row to row: i and j
      // both advance by one, so j - i is unchanged.
      const substitution = at(previous, p) + (a[i - 1] === b[j - 1] ? 0 : 1);
      const deletion = at(previous, p + 1) + 1;
      const insertion = at(current, p - 1) + 1;
      current[p] = Math.min(substitution, deletion, insertion);
    }
    previous = current;
  }

  return at(previous, m - n + k);
}

/**
 * 1 for identical text, 0 for nothing recovered — P14.
 *
 * Exact by construction, not an approximation: a length gap of `want.length`
 * or more already forces the score to 0 (each surplus/missing character
 * costs at least one edit), and otherwise the band doubles — 1, 2, 4, … —
 * until it is wide enough to contain the true optimal alignment, capped at
 * `want.length` because a distance that large or larger scores 0 regardless
 * of its exact value. On the degraded tier's real damage (~4.7% of a
 * ~1000-character page) the band has to reach roughly 47 before it stops
 * growing, which is a real, roughly-10x win, not an asymptotic one — the
 * worst case (heavy damage, most of the page different) still costs close to
 * the full O(n²) it always did.
 */
export function characterMatch(expected: string, actual: string): number {
  const want = collapse(expected);
  const got = collapse(actual);
  if (want === '') return got === '' ? 1 : 0;
  if (want === got) return 1;
  if (Math.abs(want.length - got.length) >= want.length) return 0;

  for (let k = 1; ; k = Math.min(k * 2, want.length)) {
    const distance = bandedEditDistance(want, got, k);
    if (distance <= k) return Math.max(0, 1 - distance / want.length);
    if (k >= want.length) return 0;
  }
}

/**
 * The best character-level match for one ground-truth value anywhere in the OCR
 * text. A value that survived intact scores 1; one the stamp destroyed scores
 * near 0, whatever the rest of the page did.
 *
 * P14 left this function's O(pageLen x valueLen^2) shape alone — deliberately,
 * not an oversight. The review's own suggested fix does not survive contact
 * with what this is actually scanning for:
 *
 * - A sender-window cap is wrong, not just slow. `aktenzeichen` and
 *   `bescheid_date` are body text, nowhere near the letterhead a sender
 *   window would keep; capping to it would silently zero both and move the
 *   degraded tier's 0.8206 field-match score — an accuracy regression
 *   dressed as a performance fix.
 * - A first-N-KB cap (N >= 2048) is honest but currently pointless: today's
 *   fixture pages are under 1 KB, so N >= 2048 never trims anything and the
 *   "fix" would ship unmeasured. Taking it anyway would be a real behaviour
 *   change on the longer real pages run 2 exists to handle — exactly the
 *   scenario this finding is about — with no corpus here to prove it safe.
 *
 * Reached only from `src/synth/probe.test.ts` (confirmed: no call site in
 * `scripts/` or the rest of `src/`), so the cost is real but not on any path
 * a document takes through the pipeline.
 */
export function bestValueMatch(value: string, haystack: string): number {
  const want = collapse(value);
  const got = collapse(haystack);
  if (want === '') return 1;
  if (got.includes(want)) return 1;

  let best = 0;
  for (let start = 0; start + 1 < got.length; start++) {
    const window = got.slice(start, start + want.length);
    best = Math.max(best, 1 - editDistance(want, window) / want.length);
    if (best === 1) break;
  }
  return Math.max(0, best);
}

/** The text the generator wrote into each document — ground truth for the page. */
export async function groundTruthText(
  documents: readonly PlannedDocument[],
): Promise<Map<number, string>> {
  const out = new Map<number, string>();
  for (const doc of documents) {
    out.set(doc.index, (await renderDocument(doc)).text);
  }
  return out;
}

/** Ground-truth values read from `golden/labels.jsonl`, as printed on the page. */
export function valuesFromLabels(): (docId: string) => GroundTruthValues | null {
  const labels = labelsById(readLabels());
  return (docId) => {
    const label = labels.get(docId);
    if (label?.fields == null) return null;
    return {
      issuing_authority: label.fields.issuing_authority,
      aktenzeichen: label.fields.aktenzeichen,
      bescheid_date: toGerman(label.fields.bescheid_date),
    };
  };
}

export interface ProbeOptions {
  count?: number;
  seed?: number;
  values?: (docId: string) => GroundTruthValues | null;
}

export async function runCapabilityProbe(
  inputs: ProbeInputs,
  options: ProbeOptions = {},
): Promise<ProbeResult> {
  const count = options.count ?? 24;
  const seed = options.seed ?? 1;
  const values = options.values ?? valuesFromLabels();
  const planned = planCorpus(count, seed);
  const pageTruth = await groundTruthText(planned);

  const scores = {
    clean: { field: [] as number[], page: [] as number[] },
    degraded: { field: [] as number[], page: [] as number[] },
  };
  let degradedNeedingReview = 0;

  const measure = async (docId: string, expectedPage: string, into: (typeof scores)['clean']) => {
    const text = await inputs.ocrText(docId);
    into.page.push(characterMatch(expectedPage, text));
    const truth = values(docId);
    if (truth !== null) {
      into.field.push(
        (bestValueMatch(truth.issuing_authority, text) +
          bestValueMatch(truth.aktenzeichen, text) +
          bestValueMatch(truth.bescheid_date, text)) /
          3,
      );
    }
  };

  for (const doc of planned) {
    const expectedPage = pageTruth.get(doc.index) ?? '';
    await measure(doc.docId, expectedPage, scores.clean);

    const degradedId = docIdFor(seed, doc.index, 'degraded');
    await measure(degradedId, expectedPage, scores.degraded);
    if ((await inputs.gateDecision(degradedId)) === 'needs_review') degradedNeedingReview += 1;
  }

  const mean = (list: number[]): number =>
    list.length === 0 ? 0 : list.reduce((sum, value) => sum + value, 0) / list.length;

  const clean: TierScore = {
    tier: 'clean',
    documents: scores.clean.page.length,
    meanFieldMatch: mean(scores.clean.field),
    meanPageMatch: mean(scores.clean.page),
  };
  const degraded: TierScore = {
    tier: 'degraded',
    documents: scores.degraded.page.length,
    meanFieldMatch: mean(scores.degraded.field),
    meanPageMatch: mean(scores.degraded.page),
  };

  return {
    clean,
    degraded,
    gapPoints: (clean.meanFieldMatch - degraded.meanFieldMatch) * 100,
    pageGapPoints: (clean.meanPageMatch - degraded.meanPageMatch) * 100,
    degradedNeedingReview,
  };
}
