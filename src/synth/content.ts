import type { VerwaltungsaktDocType } from '../contracts/doctype.ts';
import { addDays, toIso, type IsoDate } from '../rules/dates.ts';
import { authoritiesFor, type Authority } from '../rules/authorities.ts';
import { createPrng, type Prng } from './prng.ts';
import { expectedDeadline, expectedServiceDate, thirdDayKind } from './expected-deadline.ts';

/**
 * The seeded content model behind the synthetic corpus.
 *
 * Nothing here touches the filesystem: `planCorpus` is a pure function of
 * `(count, seed)` so the same seed reproduces the same documents, and the
 * assertions in `content.test.ts` can check spec rule 8 without rendering a
 * single PDF.
 */

export type Ambiguity = 'department_suffix' | 'spaced_aktenzeichen' | 'second_date';

export type Tier = 'clean' | 'degraded' | 'adversarial';

export interface PlannedDocument {
  docId: string;
  index: number;
  doctype: VerwaltungsaktDocType;
  authority: Authority;
  /** The authority string as printed and as labelled — department included. */
  authorityLabel: string;
  /** Verbatim, spaces and all. Compared exactly. */
  aktenzeichen: string;
  bescheidDate: IsoDate;
  /** Present only on the `second_date` ambiguity. Never the Bescheiddatum. */
  paymentDueDate?: IsoDate;
  subject: string;
  amount: string;
  ambiguities: Ambiguity[];
  serviceDate: IsoDate;
  fictionDay: 'plain' | 'weekend' | 'holiday';
  expectedDeadline: IsoDate;
}

/**
 * The corpus date window. Fixed and historical so the generated Bescheiddaten
 * never drift into F7.S1's `implausible_date` bound as wall-clock time passes.
 */
export const DATE_WINDOW = { from: '2025-02-01', to: '2025-11-30' } as const;

/** How many documents get a shifted fiction day, per spec rule 8's floors. */
const WEEKEND_FICTION_DAYS = 6;
const HOLIDAY_FICTION_DAYS = 4;

const STREETS = [
  'Lindenweg',
  'Am Mühlbach',
  'Rosenstraße',
  'Kirchplatz',
  'Birkenallee',
  'Feldstraße',
  'Bahnhofstraße',
  'Zur alten Ziegelei',
] as const;

function datesInWindow(): IsoDate[] {
  const out: IsoDate[] = [];
  let cursor: IsoDate = DATE_WINDOW.from;
  while (cursor <= DATE_WINDOW.to) {
    out.push(cursor);
    cursor = addDays(cursor, 1);
  }
  return out;
}

const ALL_DATES = datesInWindow();

function renderAktenzeichen(authority: Authority, prng: Prng, spaced: boolean): string {
  let out = '';
  for (const char of authority.aktenzeichen.template) {
    if (char === '#') out += String(prng.int(10));
    else out += spaced ? ' ' : char;
  }
  return out;
}

function amountFor(prng: Prng, doctype: VerwaltungsaktDocType): string {
  const cents =
    doctype === 'grundsteuer_messbetrag' ? 4_000 + prng.int(26_000) : 12_000 + prng.int(48_000);
  return (cents / 100).toFixed(2).replace('.', ',');
}

function subjectFor(prng: Prng, authority: Authority): string {
  const street = prng.pick(STREETS);
  const number = 1 + prng.int(120);
  const city = authority.address.split(', ')[1] ?? authority.address;
  return `Grundstück ${street} ${number}, ${city}`;
}

/** Reserve `howMany` entries of `pool` deterministically, removing them. */
function take<T>(pool: T[], howMany: number): T[] {
  return pool.splice(0, Math.min(howMany, pool.length));
}

export function docIdFor(seed: number, index: number, tier: Tier = 'clean'): string {
  const base = `syn-${seed}-${String(index).padStart(3, '0')}`;
  return tier === 'clean' ? base : `${base}-${tier}`;
}

/**
 * Plan `count` clean-tier documents at `seed`.
 *
 * DocTypes alternate so any prefix of the corpus carries both branches. The
 * three injected ambiguities (spec rule 4) are each placed on at least one
 * document per DocType pool, and the fiction-day floors of spec rule 8 are
 * reserved before the remaining documents draw an ordinary date.
 */
export function planCorpus(count: number, seed: number): PlannedDocument[] {
  const prng = createPrng(seed);

  const indices = Array.from({ length: count }, (_, i) => i);
  const taxIndices = prng.shuffled(indices.filter((i) => i % 2 === 0));
  const municipalIndices = prng.shuffled(indices.filter((i) => i % 2 === 1));

  const ambiguityByIndex = new Map<number, Ambiguity[]>();
  const addAmbiguity = (index: number | undefined, kind: Ambiguity): void => {
    if (index === undefined) return;
    const current = ambiguityByIndex.get(index) ?? [];
    current.push(kind);
    ambiguityByIndex.set(index, current);
  };
  const kinds: Ambiguity[] = ['department_suffix', 'spaced_aktenzeichen', 'second_date'];
  kinds.forEach((kind, slot) => {
    addAmbiguity(taxIndices[slot], kind);
    addAmbiguity(municipalIndices[slot], kind);
  });

  // Reserve which documents carry a shifted fiction day before any date is drawn.
  const shiftPool = prng.shuffled(indices);
  const weekendIndices = new Set(take(shiftPool, WEEKEND_FICTION_DAYS));
  const holidayIndices = new Set(take(shiftPool, HOLIDAY_FICTION_DAYS));

  const authorityCursor = new Map<VerwaltungsaktDocType, number>();
  const nextAuthority = (doctype: VerwaltungsaktDocType): Authority => {
    const pool = authoritiesFor(doctype);
    const at = authorityCursor.get(doctype) ?? prng.int(pool.length);
    authorityCursor.set(doctype, at + 1);
    return pool[at % pool.length]!;
  };

  return indices.map((index) => {
    const doctype: VerwaltungsaktDocType =
      index % 2 === 0 ? 'grundsteuer_messbetrag' : 'kommunal_gebuehren';
    const authority = nextAuthority(doctype);
    const ambiguities = ambiguityByIndex.get(index) ?? [];

    const wanted: 'plain' | 'weekend' | 'holiday' = weekendIndices.has(index)
      ? 'weekend'
      : holidayIndices.has(index)
        ? 'holiday'
        : 'plain';
    const bescheidDate = pickDate(prng, authority, wanted);

    const authorityLabel = ambiguities.includes('department_suffix')
      ? `${authority.name} - ${authority.department}`
      : authority.name;

    return {
      docId: docIdFor(seed, index),
      index,
      doctype,
      authority,
      authorityLabel,
      aktenzeichen: renderAktenzeichen(
        authority,
        prng,
        ambiguities.includes('spaced_aktenzeichen'),
      ),
      bescheidDate,
      ...(ambiguities.includes('second_date') && {
        paymentDueDate: addDays(bescheidDate, 28 + prng.int(10)),
      }),
      subject: subjectFor(prng, authority),
      amount: amountFor(prng, doctype),
      ambiguities,
      serviceDate: expectedServiceDate(bescheidDate, authority.bundesland),
      fictionDay: thirdDayKind(bescheidDate, authority.bundesland),
      expectedDeadline: expectedDeadline(bescheidDate, authority.bundesland),
    };
  });
}

function pickDate(
  prng: Prng,
  authority: Authority,
  wanted: 'plain' | 'weekend' | 'holiday',
): IsoDate {
  const candidates = ALL_DATES.filter(
    (date) => thirdDayKind(date, authority.bundesland) === wanted,
  );
  if (candidates.length === 0) {
    throw new Error(
      `no ${wanted} third-day date available for ${authority.id} in the corpus window`,
    );
  }
  return prng.pick(candidates);
}

/** The corpus label epoch. Fixed so `golden/labels.jsonl` is byte-reproducible. */
export const LABEL_EPOCH = toIso(new Date(Date.UTC(2026, 0, 1))) + 'T00:00:00.000Z';
export const LABEL_VERSION = 'synthetic-1';
