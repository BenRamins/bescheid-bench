import {
  isOutOfDomain,
  OUT_OF_DOMAIN_REASON,
  VERWALTUNGSAKT_DOCTYPES,
  type DocType,
  type VerwaltungsaktDocType,
} from '../contracts/doctype.ts';
import { addDays, addMonthsBgb, isWeekend, weekday, type IsoDate } from './dates.ts';
import { resolveLand, type LandOutcome } from './land.ts';
import { holidayName, isPublicHoliday, type Bundesland } from './holidays.ts';

/**
 * The statutory deadline engine — F6 spec.
 *
 * This is the artefact's centrepiece: a response deadline **derived from
 * statute** with its reasoning recorded, not a fourth string pulled off the
 * page. Every transition appends a step naming the provision it rests on, so
 * `pnpm explain` prints the derivation instead of asking anyone to read source.
 *
 * The rule that matters most is the one about not answering. An authority whose
 * Bundesland cannot be determined yields `status: unresolved` and no date — never
 * a default state, never a guess. A wrong deadline that passes the gate is the
 * single failure mode this project exists to prevent, and `unresolved` is a
 * correct answer rather than a failure.
 */

export type DeadlineStatus = 'resolved' | 'unresolved';

export interface DeadlineStep {
  n: number;
  rule: string;
  provision: string;
  output: string;
}

export interface DeadlineDerivation {
  deadline_end: IsoDate | null;
  rule_applied: string;
  /** Always `ordinary_post` in run 1 — Zustellungsurkunde is backlog B-12. */
  service_assumption: 'ordinary_post';
  service_date: IsoDate | null;
  steps: DeadlineStep[];
  status: DeadlineStatus;
  bundesland: Bundesland | null;
  /** Why the derivation stopped, when it did. */
  unresolved_reason: string | null;
}

/**
 * The two statutory branches.
 *
 * They produce the same arithmetic — three-day service fiction, working-day
 * shift, one-month period — and differ in which provisions they cite. That is
 * not duplication: naming the wrong statute in a Rechtsbehelfsbelehrung is a
 * real error even when the date comes out the same, and `rule_applied` is what
 * a caseworker checks.
 */
interface Branch {
  remedy: string;
  /**
   * The provision that establishes the remedy, as a substring of `rule_applied`.
   *
   * `remedyForRuleApplied` matches on this, which is why it is a marker rather
   * than a full citation: `rule_applied` is a slash-joined list whose exact
   * wording has already changed once (the PostModG note), and a lookup keyed on
   * the whole string would go silently null the next time it does. `§ 355` and
   * `§ 70` are the two provisions that *are* the remedy — § 355 Abs. 1 AO gives
   * the Einspruch, § 70 Abs. 1 VwGO the Widerspruch — and neither appears in the
   * other branch's citation list.
   */
  remedyProvision: string;
  rule_applied: string;
  serviceFiction: string;
  workingDayShift: string;
  period: string;
}

export const BRANCHES: Record<VerwaltungsaktDocType, Branch> = {
  grundsteuer_messbetrag: {
    remedy: 'Einspruch',
    remedyProvision: '§ 355',
    rule_applied: '§ 122 Abs. 2 Nr. 1 AO / § 108 Abs. 3 AO / § 355 Abs. 1 AO',
    serviceFiction: '§ 122 Abs. 2 Nr. 1 AO (n.F. durch das PostModG, ab 2025-01-01: vier statt drei Tage)',
    workingDayShift: '§ 108 Abs. 3 AO',
    period: '§ 355 Abs. 1 AO i.V.m. § 108 Abs. 1 AO, § 188 Abs. 2 BGB',
  },
  kommunal_gebuehren: {
    remedy: 'Widerspruch',
    remedyProvision: '§ 70',
    rule_applied: '§ 41 Abs. 2 VwVfG / § 31 Abs. 3 VwVfG i.V.m. § 193 BGB / § 70 Abs. 1 VwGO',
    serviceFiction: '§ 41 Abs. 2 VwVfG (n.F. durch das PostModG, ab 2025-01-01: vier statt drei Tage)',
    workingDayShift: '§ 31 Abs. 3 VwVfG i.V.m. § 193 BGB',
    period: '§ 70 Abs. 1 VwGO i.V.m. § 57 Abs. 2 VwGO, § 188 Abs. 2 BGB',
  },
};

/**
 * Both statutory remedies, deduplicated, in branch order.
 *
 * Derived from `BRANCHES` rather than written out again, so a third branch
 * brings its remedy here — and into the rubric's fourth check — without anyone
 * remembering to add it.
 */
export const REMEDIES: readonly string[] = [
  ...new Set(VERWALTUNGSAKT_DOCTYPES.map((doctype) => BRANCHES[doctype].remedy)),
];

/**
 * The remedy a `rule_applied` string implies — `Einspruch`, `Widerspruch`, or
 * `null` when the string names neither branch or names both.
 *
 * This exists because `rule_applied` is the pipeline's own statement of which
 * statute the deadline rests on, and the remedy follows from the statute rather
 * than from anything a model read off the page. Two callers use it and they must
 * agree: `src/generate/generate.ts` puts the answer into the prompt as a
 * constraint, and `src/eval/rubric.ts` checks the produced draft against it. One
 * function, so the constraint and the check cannot drift apart.
 *
 * `null` on both zero matches and more than one, the same `matched.length === 1`
 * rule `src/classify/classify.ts` applies to a remedy heading: an ambiguous
 * citation is not a licence to pick one.
 */
export function remedyForRuleApplied(ruleApplied: string): string | null {
  const matched = VERWALTUNGSAKT_DOCTYPES.filter((doctype) =>
    ruleApplied.includes(BRANCHES[doctype].remedyProvision),
  );
  return matched.length === 1 ? BRANCHES[matched[0]!].remedy : null;
}

/** Both statutory branches are implemented as of F6.S2. */
export const IMPLEMENTED_BRANCHES: VerwaltungsaktDocType[] = [
  'grundsteuer_messbetrag',
  'kommunal_gebuehren',
];

/**
 * The Bekanntgabefiktion: a notice sent by ordinary post counts as served this
 * many days after posting — § 122 Abs. 2 Nr. 1 AO, § 41 Abs. 2 VwVfG.
 *
 * **Settled 2026-08-01**, against the official free text at
 * gesetze-im-internet.de (read-only GET, nothing published):
 *
 * - § 122 Abs. 2 Nr. 1 AO: "…am **vierten** Tage nach der Aufgabe zur Post."
 * - § 41 Abs. 2 S. 1 VwVfG: "…gilt am **vierten** Tag nach der Aufgabe zur Post
 *   als bekannt gegeben."
 * - Art. 97 § 1 Abs. 15 EGAO (transitional, AO side) applies the four-day text
 *   to everything "nach dem 31. Dezember 2024 zur Post gegeben" — one boundary
 *   date, 2025-01-01. VwVfG's own commencement (Art. 43 Abs. 2 PostModG) has no
 *   transitional article of its own, so it governs from the same date.
 *
 * Both provisions moved from three days to four with the
 * Postrechtsmodernisierungsgesetz (PostModG). Full citations, the corpus impact
 * (16 of 48 labels moved when this landed) and why the branch keys on
 * `bescheid_date` are in
 * `docs/adr/ADR-0003-service-fiction-is-four-days-from-2025.md`.
 *
 * `postedOn` is the *Aufgabe zur Post* date. The pipeline passes `bescheid_date`
 * for it — a pre-existing proxy (the pipeline never observes the actual mailing
 * date) that this branch makes load-bearing at the boundary, so it is written
 * down here rather than left implicit.
 *
 * `src/synth/expected-deadline.ts` holds the same branch as a second,
 * independent implementation — its own boundary date, its own literals, no
 * import of this function — so `service-fiction.test.ts`'s differential pin
 * stays meaningful: a wrong value on either side alone fails loudly instead of
 * the two agreeing at 100% on a shared mistake.
 */
export const SERVICE_FICTION_REFORM_DATE: IsoDate = '2025-01-01';

export function serviceFictionDays(postedOn: IsoDate): 3 | 4 {
  return postedOn >= SERVICE_FICTION_REFORM_DATE ? 4 : 3;
}

export interface DeadlineInput {
  doctype: DocType;
  /** ISO. A missing or malformed date is `unresolved`, not a guess. */
  bescheid_date: string | null;
  /** The authority as extracted — mapped to a Bundesland, or `unresolved`. */
  authority: string | null;
  /**
   * The Bundesland, already resolved by the caller. The pipeline resolves once
   * and passes the outcome to both this engine and the checks, so the two can
   * never disagree and the page context is read exactly once. Absent, the engine
   * resolves from the authority string alone — which is all a direct caller has.
   */
  land?: LandOutcome;
}

function unresolved(
  reason: string,
  steps: DeadlineStep[],
  rule_applied: string,
  bundesland: Bundesland | null = null,
  service_date: IsoDate | null = null,
): DeadlineDerivation {
  return {
    deadline_end: null,
    rule_applied,
    service_assumption: 'ordinary_post',
    service_date,
    steps,
    status: 'unresolved',
    bundesland,
    unresolved_reason: reason,
  };
}

/** Why a day is not a working day, phrased for the trace. */
function nonWorkingReason(date: IsoDate, land: Bundesland): string | null {
  const day = weekday(date);
  if (day === 6) return 'Samstag';
  if (day === 0) return 'Sonntag';
  const holiday = holidayName(date, land);
  return holiday === undefined ? null : `gesetzlicher Feiertag (${holiday})`;
}

/**
 * Roll forward to the next working day, or `null` if the guard is exhausted.
 *
 * `null` rather than "whatever the cursor reached" — falling out of the loop
 * used to return a day that is still a Saturday or a holiday, stamped
 * `status: 'resolved'`, which passes the gate. The generator's twin throws in
 * the same situation, so the two disagreed on the failure mode, and a published
 * non-working Fristende is precisely what this module's docstring says must
 * become `unresolved` instead. Not reachable with today's table (the longest run
 * is four days) — it becomes reachable the moment `HOLIDAY_RULES` is widened,
 * which is live run-2 work.
 */
function shiftToWorkingDay(
  from: IsoDate,
  land: Bundesland,
  steps: DeadlineStep[],
  provision: string,
  what: string,
): IsoDate | null {
  let cursor = from;
  const reasons: string[] = [];
  let settled = false;
  for (let guard = 0; guard < 14; guard++) {
    const reason = nonWorkingReason(cursor, land);
    if (reason === null) {
      settled = true;
      break;
    }
    reasons.push(`${cursor} ist ${reason}`);
    cursor = addDays(cursor, 1);
  }
  if (!settled) return null;

  if (reasons.length > 0) {
    steps.push({
      n: steps.length + 1,
      rule: `${what} fällt nicht auf einen Werktag und verschiebt sich auf den nächsten Werktag`,
      provision,
      output: `${reasons.join('; ')} → ${cursor}`,
    });
  }
  return cursor;
}

export function deriveDeadline(input: DeadlineInput): DeadlineDerivation {
  const steps: DeadlineStep[] = [];

  if (input.doctype === 'unknown') {
    return unresolved(
      'the DocType is unknown, so no statutory branch applies',
      steps,
      'none — DocType unknown',
    );
  }

  // R3.T4. A council paper is a real administrative document that this pipeline
  // recognises and correctly declines to answer for: there is no
  // Rechtsbehelfsbelehrung, no addressee and no response period, so no statutory
  // period runs and there is nothing to derive. This is a *different* answer
  // from `unknown` — the classifier succeeded — and the reason string says so,
  // because "we could not tell what this is" and "we know what this is and it
  // is out of scope" send a caseworker to two different places.
  if (isOutOfDomain(input.doctype)) {
    return unresolved(
      `${OUT_OF_DOMAIN_REASON}: a ${input.doctype} is not a Verwaltungsakt — no ` +
        'Rechtsbehelfsbelehrung, no addressee and no response period, so no statutory period runs',
      steps,
      'none — DocType out of domain',
    );
  }

  const branch = BRANCHES[input.doctype];

  if (!IMPLEMENTED_BRANCHES.includes(input.doctype)) {
    return unresolved(
      `the ${input.doctype} branch is not implemented yet`,
      steps,
      branch.rule_applied,
    );
  }

  const bescheidDate = input.bescheid_date;
  if (bescheidDate === null || !/^\d{4}-\d{2}-\d{2}$/.test(bescheidDate)) {
    return unresolved(
      'no usable Bescheiddatum: the statutory clock has no start',
      steps,
      branch.rule_applied,
    );
  }

  // Spec rule 5, as amended by R2: the Bundesland comes from the authority, and
  // an authority whose Land cannot be determined stops the derivation. Holidays
  // differ by Land, so guessing one is guessing the deadline.
  //
  // What has widened is *how* the Land may be determined — the registry is no
  // longer the only way. `src/rules/land.ts` owns the cascade; `unresolved` now
  // means the Land is genuinely undeterminable, which is the case the rule was
  // written for.
  const outcome = input.land ?? resolveLand(input.authority, null);
  if (outcome.land === null) {
    steps.push({
      n: 1,
      rule: 'Bekanntgabe durch Aufgabe zur Post',
      provision: branch.serviceFiction,
      output: `Bescheiddatum ${bescheidDate}`,
    });
    return unresolved(outcome.reason, steps, branch.rule_applied);
  }

  const land = outcome.land;

  // Spec rule 5 as amended by ADR-0003: the fiction is three days before the
  // PostModG boundary and four from it — see `serviceFictionDays` above.
  const days = serviceFictionDays(bescheidDate);

  steps.push({
    n: 1,
    rule:
      'Bekanntgabe durch Aufgabe zur Post; der Bescheid gilt als am ' +
      `${days === 4 ? 'vierten' : 'dritten'} Tag nach Aufgabe bekanntgegeben`,
    provision: branch.serviceFiction,
    // A registry hit prints exactly what it always printed. An inferred Land
    // prints where it came from, so `pnpm explain` shows the provenance of the
    // one input a reader cannot check by eye.
    output:
      outcome.method === 'registry' && outcome.authority !== undefined
        ? `Bescheiddatum ${bescheidDate}, Behörde ${outcome.authority.name} (${land})`
        : `Bescheiddatum ${bescheidDate}, Behörde ${(input.authority ?? '').trim()} ` +
          `(${land}, ermittelt aus ${outcome.evidence})`,
  });

  const fictionDay = addDays(bescheidDate, days);
  steps.push({
    n: 2,
    rule: `${days === 4 ? 'Vierter' : 'Dritter'} Tag nach Aufgabe zur Post (${days} Tage)`,
    provision: branch.serviceFiction,
    output: `${bescheidDate} + ${days} Tage → ${fictionDay}`,
  });

  const serviceDate = shiftToWorkingDay(
    fictionDay,
    land,
    steps,
    branch.workingDayShift,
    `Der ${days === 4 ? 'vierte' : 'dritte'} Tag`,
  );
  if (serviceDate === null) {
    return unresolved(
      `der Bekanntgabetag konnte nicht auf einen Werktag verschoben werden — ` +
        `14 aufeinanderfolgende arbeitsfreie Tage ab ${fictionDay} in ${land}; die Feiertagstabelle prüfen`,
      steps,
      branch.rule_applied,
      land,
    );
  }

  const periodEnd = addMonthsBgb(serviceDate, 1);
  steps.push({
    n: steps.length + 1,
    rule: `Die ${branch.remedy}sfrist beträgt einen Monat ab Bekanntgabe`,
    provision: branch.period,
    output: `Bekanntgabe ${serviceDate} + 1 Monat → ${periodEnd}`,
  });

  const deadlineEnd = shiftToWorkingDay(
    periodEnd,
    land,
    steps,
    branch.workingDayShift,
    'Das Fristende',
  );
  if (deadlineEnd === null) {
    return unresolved(
      `das Fristende konnte nicht auf einen Werktag verschoben werden — ` +
        `14 aufeinanderfolgende arbeitsfreie Tage ab ${periodEnd} in ${land}; die Feiertagstabelle prüfen`,
      steps,
      branch.rule_applied,
      land,
      serviceDate,
    );
  }

  steps.push({
    n: steps.length + 1,
    rule: `Fristende: ${branch.remedy} ist bis zum Ablauf dieses Tages einzulegen`,
    provision: branch.period,
    output: deadlineEnd,
  });

  return {
    deadline_end: deadlineEnd,
    rule_applied: branch.rule_applied,
    service_assumption: 'ordinary_post',
    service_date: serviceDate,
    steps,
    status: 'resolved',
    bundesland: land,
    unresolved_reason: null,
  };
}

/** Whether a date is a working day in a Bundesland — exported for the tests. */
export function isWorkingDay(date: IsoDate, land: Bundesland): boolean {
  return !isWeekend(date) && !isPublicHoliday(date, land);
}
