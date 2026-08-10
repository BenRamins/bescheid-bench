import { DOCTYPES, isOutOfDomain, type DocType } from '../contracts/doctype.ts';
import { ocrText, type OcrResult } from '../ocr/types.ts';
import { REMEDY_HEADING } from '../ocr/regions.ts';
import { AUTHORITIES, normaliseAuthority, resolveAuthority } from '../rules/authorities.ts';
import type { LlmAdapter } from '../llm/types.ts';
import { renderPrompt } from '../extract/prompt.ts';

/**
 * DocType classification — F4 spec.
 *
 * Rule-first, and deliberately so: the remedy formula a Bescheid must carry is
 * the most reliable signal on the page, and asking a model to re-derive it would
 * add cost and variance for nothing. The model is consulted only when the rules
 * are genuinely inconclusive.
 *
 * Rule 2 is absolute: **no Rechtsbehelfsbelehrung means `unknown`**, whatever
 * else the page says. A document without one is not a Verwaltungsakt for this
 * evaluation, and guessing a type for it would put a statutory deadline on
 * something that has no statutory deadline.
 */

/** Raised where a caller needs an exception rather than a value. */
export class DocTypeUnknown extends Error {
  override readonly name = 'DocTypeUnknown';

  constructor(
    readonly docId: string,
    readonly reason: string,
  ) {
    super(`${docId}: ${reason}`);
  }
}

/**
 * Re-exported, not redeclared — R8. Two copies of this pattern is two chances
 * for the region split and the presence test to disagree about whether a
 * document carries a remedy instruction at all. `src/ocr/regions.ts` owns it.
 */
export { REMEDY_HEADING };

/** The remedy formula each branch must carry. */
const REMEDY_PHRASES: { doctype: DocType; pattern: RegExp; label: string }[] = [
  { doctype: 'grundsteuer_messbetrag', pattern: /\bEinspruch\b/i, label: 'Einspruch' },
  { doctype: 'kommunal_gebuehren', pattern: /\bWiderspruch\b/i, label: 'Widerspruch' },
];

export interface ClassificationEvidence {
  /** The remedy phrase matched, or null when none was found. */
  remedy_phrase: string | null;
  /** The authority string matched, or null. */
  authority: string | null;
  /** The authority pattern that matched — the family, not the instance. */
  authority_pattern: string | null;
  has_rechtsbehelfsbelehrung: boolean;
}

export interface Classification {
  doctype: DocType;
  /** Never empty — F4 spec rule 3. */
  reason: string;
  evidence: ClassificationEvidence;
  /** Which layer decided. */
  decided_by: 'rules' | 'llm' | 'rules_after_llm';
  prompt_version: string | null;
}

function remedyRegionText(ocr: OcrResult): string {
  const regions = ocr.pages
    .flatMap((page) => page.regions)
    .filter((region) => region.kind === 'remedy')
    .map((region) => region.text);
  return regions.join('\n');
}

function letterheadText(ocr: OcrResult): string {
  return ocr.pages
    .flatMap((page) => page.regions)
    .filter((region) => region.kind === 'letterhead')
    .map((region) => region.text)
    .join('\n');
}

/** The authority family a letterhead belongs to, used as the pattern evidence. */
function authorityPatternFor(name: string): string {
  return /^finanzamt/i.test(name.trim()) ? 'Finanzamt <Ort>' : 'Stadt/Gemeinde <Ort>';
}

/**
 * Options that change what the classifier is *allowed* to answer — V2.
 *
 * Not a tuning knob and not a feature: it exists so the out-of-domain result can
 * be measured rather than asserted. 23/23 OParl documents held with
 * `doctype_out_of_domain` is close to a tautology while `kommunale_vorlage`
 * exists — the classifier recognises a Beratungsfolge, maps it to a DocType, and
 * that DocType hardcodes `unresolved`. It proves the wiring is connected. It
 * does not prove the gate exercises judgement on documents nobody here wrote.
 *
 * Turning the enum off forces the same real documents through the same rules
 * with only the two Verwaltungsakt branches and `unknown` available, which is
 * the question a reader actually cares about: what does this pipeline do when it
 * meets something it was not built for and has no escape hatch for?
 */
export interface ClassifyOptions {
  /**
   * Whether `kommunale_vorlage` may be returned at all. Default `true` — every
   * production path keeps run 2's behaviour byte-for-byte, and
   * `classify.test.ts` asserts that the default is the pre-V2 answer.
   */
  outOfDomain?: boolean;
}

/** The DocTypes the model may be offered, given the options. */
export function allowedDoctypes(options: ClassifyOptions = {}): DocType[] {
  return options.outOfDomain === false
    ? DOCTYPES.filter((doctype) => !isOutOfDomain(doctype))
    : [...DOCTYPES];
}

/**
 * Rule-layer classification. Pure and synchronous — F4 spec rule 1.
 */
export function classify(ocr: OcrResult, options: ClassifyOptions = {}): Classification {
  const whole = ocrText(ocr);
  const remedy = remedyRegionText(ocr) || whole;
  const letterhead = letterheadText(ocr) || whole.split('\n').slice(0, 4).join('\n');

  const hasHeading = REMEDY_HEADING.test(whole);
  const authority = resolveAuthority(letterhead) ?? matchAuthorityAnywhere(whole);

  const evidence: ClassificationEvidence = {
    remedy_phrase: null,
    authority: authority?.name ?? null,
    authority_pattern: authority === undefined ? null : authorityPatternFor(authority.name),
    has_rechtsbehelfsbelehrung: hasHeading,
  };

  // R3.T4 — a municipal council paper, recognised *affirmatively*.
  //
  // Placed before rule 2 because it is a stronger statement than rule 2's. "No
  // Rechtsbehelfsbelehrung" says only that the document could not be placed;
  // `kommunale_vorlage` says the pipeline knows exactly what this is and that it
  // is out of its domain. The distinction is the whole point of R3: a corpus of
  // real documents the pipeline was never built for, correctly refused rather
  // than correctly confused.
  //
  // The evidence is affirmative and never merely the *absence* of a remedy —
  // that would reclassify every unreadable scan as a council paper. It needs a
  // structural marker that a Bescheid does not carry, and it needs the remedy to
  // be absent, because a document with both is something this rule has no
  // business deciding.
  // V2.T1 — with the enum disabled this branch is skipped entirely, and the
  // document falls to rule 2 and the remedy-phrase rules like any other. The
  // marker is still *found*; it simply has nowhere to go, which is exactly the
  // situation a pipeline without a `kommunale_vorlage` DocType would be in.
  const vorlage = options.outOfDomain === false ? null : matchVorlage(whole);
  if (vorlage !== null && !hasHeading) {
    return {
      doctype: 'kommunale_vorlage',
      reason:
        `municipal council paper: ${vorlage}, and no Rechtsbehelfsbelehrung — this is a Vorlage, ` +
        'not a Verwaltungsakt, so it carries no addressee, no remedy and no response period',
      evidence,
      decided_by: 'rules',
      prompt_version: null,
    };
  }

  // Rule 2, absolute: no Rechtsbehelfsbelehrung, no DocType.
  if (!hasHeading) {
    return {
      doctype: 'unknown',
      reason:
        'no Rechtsbehelfsbelehrung found: without a remedy instruction the document is not a ' +
        'Verwaltungsakt for this evaluation, whatever the letterhead says' +
        (authority === undefined ? '' : ` (letterhead matched "${authority.name}")`),
      evidence,
      decided_by: 'rules',
      prompt_version: null,
    };
  }

  const matched = REMEDY_PHRASES.filter((entry) => entry.pattern.test(remedy));
  evidence.remedy_phrase = matched.length === 1 ? matched[0]!.label : null;

  if (matched.length === 1) {
    const decided = matched[0]!;
    const agrees = authority !== undefined && authority.doctype === decided.doctype;
    return {
      doctype: decided.doctype,
      reason:
        `remedy phrase "${decided.label}" in the Rechtsbehelfsbelehrung; ` +
        (authority === undefined
          ? 'authority pattern not matched (letterhead unreadable), decided on the remedy alone'
          : agrees
            ? `authority "${authority.name}" matches the ${authorityPatternFor(authority.name)} pattern`
            : `authority "${authority.name}" matches ${authorityPatternFor(authority.name)}, which ` +
              'disagrees with the remedy — the remedy formula is the statutory signal and wins'),
      evidence,
      decided_by: 'rules',
      prompt_version: null,
    };
  }

  return {
    doctype: 'unknown',
    reason:
      matched.length === 0
        ? 'a Rechtsbehelfsbelehrung is present but names neither Einspruch nor Widerspruch, so ' +
          'the statutory branch is undetermined'
        : 'the Rechtsbehelfsbelehrung names both Einspruch and Widerspruch, so the statutory ' +
          'branch is ambiguous',
    evidence,
    decided_by: 'rules',
    prompt_version: null,
  };
}

/**
 * Structural markers of a German municipal council paper — R3.T4.
 *
 * Every one is part of the *apparatus* of council business rather than its
 * subject matter, which is what makes them safe: a Bescheid addressed to a
 * citizen has no committee routing table and proposes no resolution.
 *
 * `Beratungsfolge` — the list of committees a paper passes through, with dates —
 * is the strongest of them and appeared on every document in the OParl corpus.
 * `Drucksache`, `Sitzungsvorlage` and `Beschlussvorlage` are the standard
 * headings; `Beschlussvorschlag` is the proposed resolution itself.
 *
 * Deliberately *not* on this list: `Vorlage` on its own, and `Gemeindevertretung`
 * on its own. Both appear in ordinary municipal correspondence — a
 * Gebührenbescheid can name the council that set the rate — and matching them
 * would pull real Verwaltungsakte out of the domain the pipeline exists for,
 * which is a far more expensive mistake than leaving a council paper as
 * `unknown`.
 */
const VORLAGE_MARKERS: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /\bberatungsfolge\b/i, label: 'a Beratungsfolge (committee routing table)' },
  { pattern: /\bbeschlussvorlage\b/i, label: 'headed "Beschlussvorlage"' },
  { pattern: /\bsitzungsvorlage\b/i, label: 'headed "Sitzungsvorlage"' },
  { pattern: /\bmitteilungs-?vorlage\b/i, label: 'headed "Mitteilungsvorlage"' },
  { pattern: /\bbeschlussvorschlag\b/i, label: 'carries a Beschlussvorschlag' },
  { pattern: /\bdrucksache\b/i, label: 'carries a Drucksache number' },
  { pattern: /\bvorlage\s+an\s+die\b/i, label: 'headed "Vorlage an die …"' },
];

/** The marker that identified a council paper, or `null`. */
export function matchVorlage(text: string): string | null {
  const hit = VORLAGE_MARKERS.find((marker) => marker.pattern.test(text));
  return hit?.label ?? null;
}

function matchAuthorityAnywhere(text: string): (typeof AUTHORITIES)[number] | undefined {
  const needle = normaliseAuthority(text);
  return [...AUTHORITIES]
    .sort((a, b) => b.name.length - a.name.length)
    .find((authority) => needle.includes(normaliseAuthority(authority.name)));
}

export const CLASSIFY_PROMPT_VERSION = 'classify.v2';

/**
 * The constrained-decoding schema, built from the DocTypes actually on offer.
 *
 * V2: with the enum disabled the model is not merely ignored if it answers
 * `kommunale_vorlage` — it is never given the option. A grammar that still
 * admits the value would let the experiment measure "the model was talked out
 * of an answer" rather than "the answer did not exist".
 */
export function classifySchema(options: ClassifyOptions = {}): Record<string, unknown> {
  return {
    type: 'object',
    properties: {
      doctype: { type: 'string', enum: allowedDoctypes(options) },
      reason: { type: 'string' },
    },
    required: ['doctype', 'reason'],
    additionalProperties: false,
  };
}

export const CLASSIFY_SCHEMA = classifySchema();

/** True when the rule layer could not reach a DocType but a remedy exists. */
export function isInconclusive(classification: Classification): boolean {
  return (
    classification.doctype === 'unknown' &&
    classification.evidence.has_rechtsbehelfsbelehrung
  );
}

/**
 * Classification with the model consulted only where the rules are
 * inconclusive. A document with no Rechtsbehelfsbelehrung never reaches the
 * model: rule 2 is not a heuristic the model may overturn.
 */
export async function classifyDocument(
  ocr: OcrResult,
  adapter: LlmAdapter | null,
  options: ClassifyOptions = {},
): Promise<Classification> {
  const ruled = classify(ocr, options);
  if (adapter === null || !isInconclusive(ruled)) return ruled;

  const allowed: readonly string[] = allowedDoctypes(options);
  const prompt = renderPrompt(CLASSIFY_PROMPT_VERSION, ocrText(ocr));
  const completion = await adapter.complete(prompt, classifySchema(options));
  const answer = completion.value as { doctype?: unknown; reason?: unknown };
  // Belt and braces over the grammar above: an adapter that ignores the schema —
  // the fixture path does — must not smuggle a disallowed DocType through.
  const doctype =
    typeof answer.doctype === 'string' && allowed.includes(answer.doctype)
      ? (answer.doctype as DocType)
      : 'unknown';

  const modelReason =
    typeof answer.reason === 'string' && answer.reason.trim() !== ''
      ? answer.reason.trim()
      : 'the model returned no evidence';

  return {
    doctype,
    reason: `rules were inconclusive (${ruled.reason}); ${CLASSIFY_PROMPT_VERSION} via ${completion.mode} answered ${doctype}: ${modelReason}`,
    evidence: ruled.evidence,
    decided_by: 'llm',
    prompt_version: CLASSIFY_PROMPT_VERSION,
  };
}
