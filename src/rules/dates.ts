/**
 * Calendar arithmetic on ISO `YYYY-MM-DD` strings, in UTC only.
 *
 * Every date in this project is a civil date with no time and no zone. Working
 * in UTC-midnight `Date` objects keeps the deadline engine free of the
 * off-by-one that a local-timezone `Date` introduces west of Greenwich.
 */

export type IsoDate = string;

const ISO_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function isIsoDate(value: string): value is IsoDate {
  if (!ISO_PATTERN.test(value)) return false;
  return toIso(fromIso(value)) === value;
}

export function fromIso(iso: IsoDate): Date {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d));
}

export function toIso(date: Date): IsoDate {
  return date.toISOString().slice(0, 10);
}

export function addDays(iso: IsoDate, days: number): IsoDate {
  const date = fromIso(iso);
  date.setUTCDate(date.getUTCDate() + days);
  return toIso(date);
}

/** 0 = Sunday … 6 = Saturday. */
export function weekday(iso: IsoDate): number {
  return fromIso(iso).getUTCDay();
}

export function isWeekend(iso: IsoDate): boolean {
  const day = weekday(iso);
  return day === 0 || day === 6;
}

export function year(iso: IsoDate): number {
  return fromIso(iso).getUTCFullYear();
}

/**
 * Add calendar months the way § 188 Abs. 2 BGB does: the period ends on the day
 * of the later month bearing the same number as the triggering day. Where that
 * month is short (31 January plus one month), § 188 Abs. 3 BGB puts the end on
 * the month's last day.
 */
export function addMonthsBgb(iso: IsoDate, months: number): IsoDate {
  const date = fromIso(iso);
  const day = date.getUTCDate();
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + months, 1));
  const lastDayOfTarget = new Date(
    Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0),
  ).getUTCDate();
  target.setUTCDate(Math.min(day, lastDayOfTarget));
  return toIso(target);
}

/** German day-month-year rendering, as it appears on a Bescheid. */
export function toGerman(iso: IsoDate): string {
  const [y, m, d] = iso.split('-') as [string, string, string];
  return `${d}.${m}.${y}`;
}

/** Inverse of `toGerman`, tolerant of a single-digit day or month. */
export function fromGerman(value: string): IsoDate | null {
  const match = /^(\d{1,2})\.\s*(\d{1,2})\.\s*(\d{4})$/.exec(value.trim());
  if (!match) return null;
  const [, d, m, y] = match as unknown as [string, string, string, string];
  const iso = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  return isIsoDate(iso) ? iso : null;
}

export function daysBetween(from: IsoDate, to: IsoDate): number {
  return Math.round((fromIso(to).getTime() - fromIso(from).getTime()) / 86_400_000);
}
