import { isIsoDate } from '../rules/dates.ts';

/**
 * The labelling conventions, executable.
 *
 * `golden/CONVENTIONS.md` is the prose; this module is the same three rules in
 * code, so a disagreement between what the document says and what the evaluator
 * does is a test failure rather than an argument.
 *
 * 1. **Authority with a department suffix** — keep the department, normalise
 *    whitespace and case for matching.
 * 2. **Aktenzeichen containing spaces** — preserve verbatim, compare exact.
 * 3. **Two dates on one document** — the Bescheiddatum is the one adjacent to
 *    the letterhead, never the payment date. Compared as exact ISO.
 */

/** Rule 1: whitespace- and case-insensitive, dash-normalised. Department kept. */
export function normaliseAuthorityForMatch(value: string): string {
  return value
    .normalize('NFC')
    .replace(/[‐-―]/g, '-')
    .replace(/\s*-\s*/g, ' - ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLocaleLowerCase('de-DE');
}

export function authorityMatches(expected: string, actual: string): boolean {
  return normaliseAuthorityForMatch(expected) === normaliseAuthorityForMatch(actual);
}

/**
 * Rule 2: exact. Not trimmed, not collapsed, not re-separated — an Aktenzeichen
 * printed with spaces is a different string from one printed with slashes, and
 * treating them as equal would hide exactly the OCR damage the format check
 * exists to catch.
 */
export function aktenzeichenMatches(expected: string, actual: string): boolean {
  return expected === actual;
}

/** Rule 3: exact ISO. A value that is not a date never matches, it is rejected. */
export function bescheidDateMatches(expected: string, actual: string): boolean {
  if (!isIsoDate(actual)) return false;
  return expected === actual;
}

/** The derived deadline is compared exactly, like the date it is derived from. */
export function deadlineMatches(expected: string, actual: string): boolean {
  return bescheidDateMatches(expected, actual);
}
