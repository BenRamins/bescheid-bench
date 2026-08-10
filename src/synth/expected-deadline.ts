import { addDays, addMonthsBgb, isWeekend, type IsoDate } from '../rules/dates.ts';
import { isPublicHoliday, type Bundesland } from '../rules/holidays.ts';

/**
 * The generator's own statutory arithmetic, used to write `expected_deadline`
 * into each synthetic label.
 *
 * This is deliberately a *second* implementation, independent of
 * `src/rules/deadline.ts`. The pipeline's engine records a numbered `steps[]`
 * trace and names provisions; this one is a flat loop written straight from the
 * statute. F6.S2.T3 then compares the two over the whole clean tier, which is a
 * differential test rather than a tautology — an engine bug has to be
 * reproduced here, in different code, to go unnoticed.
 *
 * What the two share is more than the holiday *table*, and being precise about
 * it matters: both sides import `addDays`, `addMonthsBgb` and `isWeekend` from
 * `../rules/dates.ts` and `isPublicHoliday` from `../rules/holidays.ts`. So
 * F6.S2.T3 cannot see a bug in the month-end arithmetic or the holiday data —
 * those are pinned directly by `dates.test.ts` and `holidays.test.ts`.
 *
 * **The service-fiction value is settled, not open.** Four days from
 * 2025-01-01, three before it — the Postrechtsmodernisierungsgesetz (PostModG);
 * full citations in `docs/adr/ADR-0003-service-fiction-is-four-days-from-2025.md`.
 * What stays deliberate is the *duplication*: this file keeps its own boundary
 * date (`FICTION_DAYS_REFORM_DATE` below) and its own bare `3`/`4` in
 * `fictionDays`, separate from `SERVICE_FICTION_REFORM_DATE` and
 * `serviceFictionDays` in `../rules/deadline.ts`. Importing either would hand
 * the engine's answer to its own examiner, and a wrong value would then be
 * wrong identically on both sides — the differential test would agree at 100%
 * while every derived Frist was wrong by the same offset.
 * `src/rules/service-fiction.test.ts` pins the two implementations against each
 * other instead: the value on both sides of the boundary, the fact the
 * generator agrees with the engine, and the fact they would *disagree* if one
 * side moved alone.
 *
 * Both statutory branches produce the same arithmetic and differ only in which
 * provision is cited — § 122 Abs. 2 Nr. 1 AO and § 41 Abs. 2 VwVfG give the same
 * day count, § 108 Abs. 3 AO and § 31 Abs. 3 VwVfG the working-day shift,
 * § 355 Abs. 1 AO and § 70 Abs. 1 VwGO the one-month period — so this function
 * takes only the date and the Bundesland.
 */
export function expectedDeadline(bescheidDate: IsoDate, land: Bundesland): IsoDate {
  return nextWorkingDay(addMonthsBgb(expectedServiceDate(bescheidDate, land), 1), land);
}

/**
 * The PostModG boundary, held as this file's own literal — see the module note
 * above for why it is not imported from `../rules/deadline.ts`.
 */
const FICTION_DAYS_REFORM_DATE: IsoDate = '2025-01-01';

/**
 * Three days before the boundary, four from it. The one place in this file the
 * bare offset lives — both `expectedServiceDate` and `thirdDayKind` read it
 * from here rather than each carrying their own copy, so there is exactly one
 * spot for a future edit to move and exactly one spot for
 * `service-fiction.test.ts` to pin.
 */
function fictionDays(bescheidDate: IsoDate): 3 | 4 {
  return bescheidDate >= FICTION_DAYS_REFORM_DATE ? 4 : 3;
}

/**
 * The date service is deemed to have occurred: `fictionDays` days on, then
 * shifted.
 *
 * The day count is intentionally this file's own branch, not an import of
 * `serviceFictionDays` — see the module note. Change the boundary or the count
 * only together with `../rules/deadline.ts`, and only with the corpus
 * regenerated; `src/rules/service-fiction.test.ts` fails if one moves without
 * the other.
 */
export function expectedServiceDate(bescheidDate: IsoDate, land: Bundesland): IsoDate {
  return nextWorkingDay(addDays(bescheidDate, fictionDays(bescheidDate)), land);
}

export function nextWorkingDay(iso: IsoDate, land: Bundesland): IsoDate {
  let candidate = iso;
  // Bounded so a mistake in the holiday table can never spin forever.
  for (let guard = 0; guard < 14; guard++) {
    if (!isWeekend(candidate) && !isPublicHoliday(candidate, land)) return candidate;
    candidate = addDays(candidate, 1);
  }
  throw new Error(`no working day found within 14 days of ${iso} in ${land}`);
}

/** How the raw fiction day fell, which is what the corpus balances on. */
export function thirdDayKind(
  bescheidDate: IsoDate,
  land: Bundesland,
): 'plain' | 'weekend' | 'holiday' {
  const raw = addDays(bescheidDate, fictionDays(bescheidDate));
  if (isWeekend(raw)) return 'weekend';
  if (isPublicHoliday(raw, land)) return 'holiday';
  return 'plain';
}
