import { confidenceConfig } from '../confidence/config.ts';
import { daysBetween, isIsoDate, toIso, type IsoDate } from './dates.ts';

/**
 * Plausibility bounds — F7 spec rule 2.
 *
 * A `bescheid_date` more than `max_days_bescheid_date_in_future` days in the
 * future, or before `earliest_plausible_bescheid_date`, is flagged
 * `implausible_date`. Both bounds catch the same class of error: a date that
 * parsed cleanly and is nonetheless not a Bescheiddatum — an OCR digit flip, or
 * a due date read in place of the issue date.
 *
 * The bounds live in `config/confidence.json`, not here — they move a gate
 * decision (this is a `hard` check), so they belong with the other tunables
 * where a reader can see and audit every such number in one place. They are
 * deliberately wide. A plausibility check that fires often is a check people
 * learn to ignore.
 */

export const EARLIEST_PLAUSIBLE: IsoDate = confidenceConfig().earliest_plausible_bescheid_date;
export const MAX_DAYS_IN_FUTURE = confidenceConfig().max_days_bescheid_date_in_future;

export interface PlausibilityResult {
  passed: boolean;
  reason: string;
  flag: 'implausible_date' | null;
}

export function checkBescheidDate(
  value: string,
  now: Date = new Date(),
): PlausibilityResult {
  if (value === '') {
    return { passed: false, reason: 'no Bescheiddatum was extracted', flag: 'implausible_date' };
  }

  if (!isIsoDate(value)) {
    return {
      passed: false,
      reason: `Bescheiddatum "${value}" is not a date`,
      flag: 'implausible_date',
    };
  }

  const today = toIso(now);

  if (value < EARLIEST_PLAUSIBLE) {
    return {
      passed: false,
      reason:
        `Bescheiddatum ${value} is before ${EARLIEST_PLAUSIBLE}, which predates the ` +
        'notices this pipeline handles',
      flag: 'implausible_date',
    };
  }

  const ahead = daysBetween(today, value);
  if (ahead > MAX_DAYS_IN_FUTURE) {
    return {
      passed: false,
      reason:
        `Bescheiddatum ${value} is ${ahead} days in the future (limit ${MAX_DAYS_IN_FUTURE}); ` +
        'an authority does not date a notice that far ahead',
      flag: 'implausible_date',
    };
  }

  return { passed: true, reason: `Bescheiddatum ${value} is within the plausible range`, flag: null };
}
