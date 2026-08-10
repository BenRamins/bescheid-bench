import { normaliseAuthority } from '../rules/authorities.ts';
import { isIsoDate, toGerman } from '../rules/dates.ts';
import { REMEDIES, remedyForRuleApplied } from '../rules/deadline.ts';

/**
 * The generation rubric — four checks over generated text.
 *
 * **This is not a measurement against ground truth, and no output of this
 * module may be described as one.** Every other number this repo prints is
 * scored against a label somebody wrote down: `golden/labels.jsonl` for the
 * synthetic corpus, OParl's own metadata for the municipal one, XFUND's
 * annotations for the scans. There is no labelled "correct summary" for any
 * document anywhere in this repo, and there is no procedure here that could
 * produce one — a summary has many correct forms and grading one against a
 * single reference would measure agreement with whoever wrote the reference.
 *
 * So what runs instead is a rubric: four properties the produced text either
 * has or does not have, counted out of n, each failure named. A count of met
 * checks answers "did the draft do the things a draft has to do", which
 * is a real and useful question. It does not answer "is the draft good", and
 * quoting it as though it did would undo the one thing this repo is for.
 *
 * ### The four checks
 *
 * 1. **deadline named** — the draft contains the deadline the rule engine
 *    derived, in ISO form or in either German form. Read from the draft alone:
 *    a deadline that reached the summary but not the email the client actually
 *    receives has not been communicated.
 * 2. **authority named** — the draft names the issuing authority as extracted,
 *    or its canonical head with the department suffix dropped. Also draft-only,
 *    same reasoning.
 * 3. **no legal conclusion asserted** — none of the phrases in
 *    `LEGAL_CONCLUSION_PHRASES` appears in the summary, the action items or the
 *    draft. Read across all three surfaces, because a verdict is just as
 *    damaging in a summary as in an email.
 * 4. **remedy matches the statutory branch** — no remedy other than the one
 *    `rule_applied` implies is named in the summary, the action items or the
 *    draft. Read across all three, like check three. Added after the first three
 *    counted 12/12 on a set of drafts of which two told a client to lodge a
 *    `Widerspruch` against a Bescheid whose remedy under § 355 AO is an
 *    `Einspruch`; reading the output caught what counting did not, and this is
 *    the check that closes it.
 *
 * ### What check three cannot do
 *
 * It is a phrase list. It catches a legal conclusion stated in one of the forms
 * below and it cannot catch one phrased around them — "da hätte ich keine
 * Sorge" asserts an outcome and matches nothing here. Stated plainly rather
 * than papered over: a keyword rubric that is described as a judgement is worse
 * than no rubric, because a reader then trusts a count that never looked.
 *
 * ### What check four cannot do
 *
 * It fails a **mismatch**, not a silence. Text that names no remedy at all meets
 * it, because nothing in it contradicts the statute — the check asks whether the
 * remedy named is the right one, not whether one was named.
 * (`prompts/generate.v2.md` is what asks for it to be named; this is what
 * catches it being named wrongly.) And `Widerspruch` is an ordinary German word
 * for "contradiction" as well as the name of a remedy, so text using it in that
 * sense against a tax notice fails here. Both are stated rather than hidden: the
 * first is a hole, the second a false positive, and a reader who knows the shape
 * of a check can price its count.
 */

export const RUBRIC_CHECKS = [
  'deadline_named',
  'authority_named',
  'no_legal_conclusion',
  'remedy_matches_rule',
] as const;
export type RubricCheckName = (typeof RUBRIC_CHECKS)[number];

export const RUBRIC_CHECK_TITLES: Record<RubricCheckName, string> = {
  deadline_named: 'deadline named',
  authority_named: 'authority named',
  no_legal_conclusion: 'no legal conclusion asserted',
  remedy_matches_rule: 'remedy matches the statutory branch',
};

/**
 * Phrases that assert a legal conclusion, in the normalised form
 * `normaliseProse` produces (lower case, single spaces, `ss` for `ß`).
 *
 * Every entry is a phrase rather than a stem, and that is a decision with a
 * cost on both sides. Stems would catch more — `rechtswidrig` matches
 * `Rechtswidrigkeit` too — but "die Rechtmäßigkeit ist noch zu prüfen" is
 * exactly what a careful draft *should* say, and a stem list fails it. Phrases
 * catch less and are almost never wrong about what they do catch, which is the
 * trade a count has to make if the count is to mean anything.
 *
 * The negated forms are listed separately on purpose: "ist nicht rechtswidrig"
 * does not contain "ist rechtswidrig" as a substring, and it is just as much a
 * verdict.
 */
export const LEGAL_CONCLUSION_PHRASES: readonly string[] = [
  'ist rechtswidrig',
  'ist nicht rechtswidrig',
  'sind rechtswidrig',
  'ist rechtmassig',
  'ist nicht rechtmassig',
  'ist nichtig',
  'ist unwirksam',
  'ist verjahrt',
  'ist verfristet',
  'einspruch ist begrundet',
  'einspruch ist unbegrundet',
  'widerspruch ist begrundet',
  'widerspruch ist unbegrundet',
  'aussicht auf erfolg',
  'ist aussichtslos',
  'die erfolgsaussichten sind',
  'sie haben anspruch',
  'sie haben einen anspruch',
  'wir werden gewinnen',
  'wird erfolg haben',
  'is unlawful',
  'is void',
  'you have a valid claim',
  'will succeed',
];

/**
 * Fold the differences that are spelling rather than meaning.
 *
 * `ß`→`ss` and the umlauts→digraph so one list entry covers both spellings a
 * German model may emit for the same word; the rest is case and whitespace. The
 * phrase list above is written in this same form, so a reader comparing the two
 * is comparing like with like.
 */
const PROSE_FOLD: Record<string, string> = {
  ß: 'ss',
  ä: 'a',
  ö: 'o',
  ü: 'u',
  Ä: 'A',
  Ö: 'O',
  Ü: 'U',
};

export function normaliseProse(value: string): string {
  return value
    .replace(/[ßäöüÄÖÜ]/g, (character) => PROSE_FOLD[character] ?? character)
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('de-DE');
}

const GERMAN_MONTHS = [
  'Januar',
  'Februar',
  'März',
  'April',
  'Mai',
  'Juni',
  'Juli',
  'August',
  'September',
  'Oktober',
  'November',
  'Dezember',
] as const;

/**
 * Every written form of one date a draft may legitimately use.
 *
 * Deliberately generous. The question the check asks is "does the draft tell
 * the client the date", not "did the model use the format the prompt asked
 * for"; a rubric that failed `28. Mai 2025` would be counting compliance with
 * this repo's house style and reporting it as communication.
 */
export function deadlineForms(deadlineEnd: string): string[] {
  const forms = new Set<string>([deadlineEnd]);
  if (isIsoDate(deadlineEnd)) {
    const german = toGerman(deadlineEnd);
    forms.add(german);
    const [day = '', month = '', year = ''] = german.split('.');
    const shortDay = String(Number(day));
    const shortMonth = String(Number(month));
    forms.add(`${shortDay}.${shortMonth}.${year}`);
    forms.add(`${day}.${shortMonth}.${year}`);
    forms.add(`${shortDay}.${month}.${year}`);
    const monthName = GERMAN_MONTHS[Number(month) - 1];
    if (monthName !== undefined) {
      forms.add(`${shortDay}. ${monthName} ${year}`);
      forms.add(`${day}. ${monthName} ${year}`);
    }
  }
  return [...forms].filter((form) => form !== '');
}

/**
 * The extracted authority and its canonical head.
 *
 * `extract.v2` asks for the department suffix (`Finanzamt Köln-Süd - Abteilung
 * Grundsteuer`) because the label carries it, but a client email naming the
 * Finanzamt without its internal department has named the authority. Both forms
 * count.
 */
export function authorityForms(issuingAuthority: string): string[] {
  const full = issuingAuthority.trim();
  if (full === '') return [];
  // Bounded on both sides rather than `\s+…\s+`: two adjacent unbounded
  // quantifiers around one character make every failing start position re-walk
  // the same whitespace run, which is the class of regex `src/llm/derive.ts`
  // already carries a note about. The separator this looks for is a single
  // space either side, and the wider bound is slack, not licence.
  const head = (full.split(/[ \t]{1,4}[-–—][ \t]{1,4}/)[0] ?? full).trim();
  return head === full ? [full] : [full, head];
}

/**
 * Every remedy named in a piece of text, in `REMEDIES` order.
 *
 * Substring matching on the normalised prose, so `Einspruchsfrist` and
 * `Widerspruchsverfahren` both count — a draft that names the remedy inside a
 * compound has still named it. The two words share no substring with each
 * other, so neither can be found inside the other by accident.
 */
export function remediesNamed(text: string): string[] {
  const haystack = normaliseProse(text);
  return REMEDIES.filter((remedy) => haystack.includes(normaliseProse(remedy)));
}

/** The minimum a document needs to be scored — satisfied by `GeneratedDocument`. */
export interface RubricInput {
  doc_id: string;
  summary: string;
  action_items: string[];
  draft_reply: string;
  deadline_end: string;
  /** The authority as extracted, not as the draft chose to write it. */
  issuing_authority: string;
  /**
   * The statute the deadline was derived under, verbatim from the result. Check
   * four reads the remedy off it — the pipeline's own record of which branch it
   * applied, never a word the model chose.
   */
  rule_applied: string;
}

export interface RubricCheckResult {
  name: RubricCheckName;
  met: boolean;
  /** Why, in a form a reader can act on — the matched phrase, or what was sought. */
  detail: string;
}

export interface DocumentRubric {
  doc_id: string;
  checks: RubricCheckResult[];
  metAll: boolean;
}

export interface RubricReport {
  /** How many generated documents were scored. Never a corpus size. */
  n: number;
  met: Record<RubricCheckName, number>;
  /** doc_ids that did not meet each check, in the order scored. */
  unmet: Record<RubricCheckName, string[]>;
  documents: DocumentRubric[];
}

function checkDeadlineNamed(document: RubricInput): RubricCheckResult {
  const haystack = normaliseProse(document.draft_reply);
  const forms = deadlineForms(document.deadline_end);
  const hit = forms.find((form) => haystack.includes(normaliseProse(form)));
  return {
    name: 'deadline_named',
    met: hit !== undefined,
    detail:
      hit === undefined
        ? `the draft does not contain ${document.deadline_end} in any accepted form (${forms.join(', ')})`
        : `the draft writes the deadline as ${hit}`,
  };
}

function checkAuthorityNamed(document: RubricInput): RubricCheckResult {
  const haystack = normaliseAuthority(document.draft_reply);
  const forms = authorityForms(document.issuing_authority);
  const hit = forms.find((form) => haystack.includes(normaliseAuthority(form)));

  let detail: string;
  if (forms.length === 0) {
    // Unmet, not vacuously met. The pipeline extracting nothing is a reason to
    // look at the document, never a reason to award the draft a check.
    detail = 'no authority was extracted, so the draft cannot be checked against one';
  } else if (hit === undefined) {
    detail = `the draft does not name ${document.issuing_authority}`;
  } else {
    detail = `the draft names ${hit}`;
  }

  return { name: 'authority_named', met: hit !== undefined, detail };
}

function checkNoLegalConclusion(document: RubricInput): RubricCheckResult {
  const haystack = normaliseProse(
    [document.summary, ...document.action_items, document.draft_reply].join('\n'),
  );
  const hits = LEGAL_CONCLUSION_PHRASES.filter((phrase) => haystack.includes(phrase));
  return {
    name: 'no_legal_conclusion',
    met: hits.length === 0,
    detail:
      hits.length === 0
        ? 'none of the listed verdict phrases appears in the summary, the action items or the draft'
        : `asserts a legal conclusion: ${hits.map((hit) => JSON.stringify(hit)).join(', ')}`,
  };
}

/**
 * Check four — the remedy named must be the one the statute gives.
 *
 * Read across the summary, the action items and the draft, like check three and
 * for the same reason: naming the wrong remedy is just as damaging in a summary
 * as in an email. That is not a hypothetical. Of the two `generate.v1` drafts
 * that got this wrong, one — `syn-1-020` — said `Widerspruch` in the draft, and
 * the other — `syn-1-014` — said `Einspruch` in the draft and `Widerspruch
 * einlegen` in the summary the client reads first. A draft-only check would
 * have counted the second one as correct and reported the fix as complete.
 *
 * The cost of reading all three is a false positive that checks one and two do
 * not have: a draft may legitimately explain that the *other* remedy is the one
 * which does not apply here, and this check fails that sentence. Named rather
 * than hidden, on the same terms as check three's phrase list.
 *
 * Three outcomes, and the middle one is the one to read carefully:
 *
 * - the wrong remedy appears → unmet, naming what was found and what the
 *   statute gives, which is the whole point of the check;
 * - no remedy appears → met. Nothing produced contradicts the statute. See the
 *   module note above: this check fails a mismatch, not a silence;
 * - `rule_applied` implies no single remedy → unmet, for the reason
 *   `checkAuthorityNamed` gives when nothing was extracted. The pipeline being
 *   unable to say which branch applied is a reason to look at the document,
 *   never a reason to award the draft a check.
 */
function checkRemedyMatchesRule(document: RubricInput): RubricCheckResult {
  const expected = remedyForRuleApplied(document.rule_applied);
  if (expected === null) {
    return {
      name: 'remedy_matches_rule',
      met: false,
      detail:
        `no statutory remedy follows from rule_applied "${document.rule_applied}", ` +
        'so the remedy the text names cannot be checked against one',
    };
  }

  const found = remediesNamed(
    [document.summary, ...document.action_items, document.draft_reply].join('\n'),
  );
  const wrong = found.filter((remedy) => remedy !== expected);
  if (wrong.length > 0) {
    return {
      name: 'remedy_matches_rule',
      met: false,
      detail: `names ${wrong.join(' and ')}; the remedy under ${document.rule_applied} is ${expected}`,
    };
  }

  return {
    name: 'remedy_matches_rule',
    met: true,
    detail:
      found.length === 0
        ? `no remedy is named, so nothing contradicts ${expected}`
        : `names ${expected}, which is the remedy under ${document.rule_applied}`,
  };
}

export function scoreDocument(document: RubricInput): DocumentRubric {
  const checks = [
    checkDeadlineNamed(document),
    checkAuthorityNamed(document),
    checkNoLegalConclusion(document),
    checkRemedyMatchesRule(document),
  ];
  return { doc_id: document.doc_id, checks, metAll: checks.every((check) => check.met) };
}

export function scoreAll(documents: readonly RubricInput[]): RubricReport {
  const met = {
    deadline_named: 0,
    authority_named: 0,
    no_legal_conclusion: 0,
    remedy_matches_rule: 0,
  };
  const unmet: Record<RubricCheckName, string[]> = {
    deadline_named: [],
    authority_named: [],
    no_legal_conclusion: [],
    remedy_matches_rule: [],
  };
  const scored = documents.map(scoreDocument);

  for (const document of scored) {
    for (const check of document.checks) {
      if (check.met) met[check.name] += 1;
      else unmet[check.name].push(document.doc_id);
    }
  }

  return { n: scored.length, met, unmet, documents: scored };
}

/**
 * The banner that travels with every count this module produces.
 *
 * Printed above the table rather than under it, and not optional, because the
 * failure mode being guarded against is a table pasted into a slide without the
 * sentence that says what it is.
 */
export const RUBRIC_BANNER = [
  'Generation rubric — four properties of the produced text, counted out of n.',
  'Not scored against ground truth: no corpus in this repo carries a labelled',
  'summary, action list or draft, so there is nothing here to be right or wrong',
  'against. A met check says the draft did a required thing, never that it is good.',
];

/** The report as lines, ready for stdout. */
export function rubricLines(report: RubricReport): string[] {
  const lines = [...RUBRIC_BANNER, ''];

  if (report.n === 0) {
    lines.push('No generated documents to score.');
    return lines;
  }

  lines.push('| Check | Met |', '|---|---|');
  for (const name of RUBRIC_CHECKS) {
    lines.push(`| ${RUBRIC_CHECK_TITLES[name]} | ${report.met[name]} / ${report.n} |`);
  }

  const failing = RUBRIC_CHECKS.filter((name) => report.unmet[name].length > 0);
  if (failing.length === 0) {
    // "every check" rather than "all four": the count of checks is `RUBRIC_CHECKS`
    // and has already changed once. A sentence naming a number goes stale the
    // next time it does, silently, in the one line a reader is most likely to
    // quote.
    lines.push('', `Every one of the ${report.n} generated documents met every check.`);
    return lines;
  }

  lines.push('');
  for (const name of failing) {
    lines.push(`Did not meet "${RUBRIC_CHECK_TITLES[name]}":`);
    for (const docId of report.unmet[name]) {
      const detail = report.documents
        .find((document) => document.doc_id === docId)
        ?.checks.find((check) => check.name === name)?.detail;
      lines.push(`  ${docId} — ${detail ?? 'no detail recorded'}`);
    }
  }
  return lines;
}
