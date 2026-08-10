import { addDays, toIso, type IsoDate } from './dates.ts';

/**
 * German public holidays, resolved per Bundesland.
 *
 * Spec F6 rule 5: holidays are resolved per Bundesland, mapped from the issuing
 * authority. An authority whose Bundesland cannot be determined returns
 * `unresolved` — this table never supplies a default state.
 *
 * The nationwide set is § 2 Abs. 1 BFeiertagsG plus the three Easter-derived
 * days; the rest are Landesrecht. Days observed in only part of a Bundesland
 * (Mariä Himmelfahrt in Bavaria, which depends on the municipality's
 * denomination) are deliberately excluded rather than guessed — the same
 * refusal-to-guess rule that governs the deadline engine.
 */

export const BUNDESLAENDER = [
  'BW',
  'BY',
  'BE',
  'BB',
  'HB',
  'HH',
  'HE',
  'MV',
  'NI',
  'NW',
  'RP',
  'SL',
  'SN',
  'ST',
  'SH',
  'TH',
] as const;

export type Bundesland = (typeof BUNDESLAENDER)[number];

export function isBundesland(value: string): value is Bundesland {
  return (BUNDESLAENDER as readonly string[]).includes(value);
}

/** Anonymous Gregorian algorithm. Returns Easter Sunday for the given year. */
export function easterSunday(year: number): IsoDate {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return toIso(new Date(Date.UTC(year, month - 1, day)));
}

/** Buß- und Bettag: the Wednesday before 23 November. Saxony only. */
export function bussUndBettag(year: number): IsoDate {
  let candidate = toIso(new Date(Date.UTC(year, 10, 22)));
  while (new Date(`${candidate}T00:00:00Z`).getUTCDay() !== 3) {
    candidate = addDays(candidate, -1);
  }
  return candidate;
}

interface HolidayRule {
  name: string;
  /** `undefined` means every Bundesland observes it. */
  lands?: readonly Bundesland[];
  resolve(year: number): IsoDate;
}

const fixed = (month: number, day: number) => (year: number) =>
  toIso(new Date(Date.UTC(year, month - 1, day)));

const easterOffset = (offset: number) => (year: number) => addDays(easterSunday(year), offset);

const HOLIDAY_RULES: readonly HolidayRule[] = [
  { name: 'Neujahr', resolve: fixed(1, 1) },
  { name: 'Karfreitag', resolve: easterOffset(-2) },
  { name: 'Ostermontag', resolve: easterOffset(1) },
  { name: 'Tag der Arbeit', resolve: fixed(5, 1) },
  { name: 'Christi Himmelfahrt', resolve: easterOffset(39) },
  { name: 'Pfingstmontag', resolve: easterOffset(50) },
  { name: 'Tag der Deutschen Einheit', resolve: fixed(10, 3) },
  { name: '1. Weihnachtstag', resolve: fixed(12, 25) },
  { name: '2. Weihnachtstag', resolve: fixed(12, 26) },

  { name: 'Heilige Drei Koenige', lands: ['BW', 'BY', 'ST'], resolve: fixed(1, 6) },
  { name: 'Internationaler Frauentag', lands: ['BE', 'MV'], resolve: fixed(3, 8) },
  { name: 'Ostersonntag', lands: ['BB'], resolve: easterOffset(0) },
  { name: 'Pfingstsonntag', lands: ['BB'], resolve: easterOffset(49) },
  {
    name: 'Fronleichnam',
    lands: ['BW', 'BY', 'HE', 'NW', 'RP', 'SL'],
    resolve: easterOffset(60),
  },
  { name: 'Mariae Himmelfahrt', lands: ['SL'], resolve: fixed(8, 15) },
  { name: 'Weltkindertag', lands: ['TH'], resolve: fixed(9, 20) },
  {
    name: 'Reformationstag',
    lands: ['BB', 'HB', 'HH', 'MV', 'NI', 'SN', 'ST', 'SH', 'TH'],
    resolve: fixed(10, 31),
  },
  { name: 'Allerheiligen', lands: ['BW', 'BY', 'NW', 'RP', 'SL'], resolve: fixed(11, 1) },
  { name: 'Buss- und Bettag', lands: ['SN'], resolve: bussUndBettag },
];

const cache = new Map<string, Map<IsoDate, string>>();

/** Every public holiday in `land` during `year`, keyed by ISO date. */
export function holidaysFor(year: number, land: Bundesland): Map<IsoDate, string> {
  const key = `${year}:${land}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const table = new Map<IsoDate, string>();
  for (const rule of HOLIDAY_RULES) {
    if (rule.lands !== undefined && !rule.lands.includes(land)) continue;
    table.set(rule.resolve(year), rule.name);
  }
  cache.set(key, table);
  return table;
}

export function holidayName(iso: IsoDate, land: Bundesland): string | undefined {
  return holidaysFor(Number(iso.slice(0, 4)), land).get(iso);
}

export function isPublicHoliday(iso: IsoDate, land: Bundesland): boolean {
  return holidayName(iso, land) !== undefined;
}
