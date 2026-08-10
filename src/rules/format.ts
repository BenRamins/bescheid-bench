import type { AktenzeichenFormat, Authority } from './authorities.ts';

/**
 * Aktenzeichen format checking — F7 spec rule 1.
 *
 * Each authority has a pattern; a character violating it is rejected **with the
 * offending position in the message**. The canonical case is an `O` where a
 * digit is required, which is what OCR does to a scanned Steuernummer and what
 * a human eye slides straight past.
 *
 * The position is the whole point. "Aktenzeichen looks wrong" sends a caseworker
 * back to the document to hunt; "position 10: expected a digit, found 'O'" sends
 * them straight to the character.
 */

export class FormatCheckFailed extends Error {
  override readonly name = 'FormatCheckFailed';

  constructor(
    message: string,
    readonly position: number | null,
    readonly expected: string,
  ) {
    super(message);
  }
}

export interface FormatCheckResult {
  passed: boolean;
  reason: string;
  /** 1-based character position of the first violation, or null. */
  position: number | null;
  expected: string;
  /**
   * Whether a failure here is evidence the value is corrupted (`hard`) or
   * merely does not fit the one template this project has on file for the
   * authority (`soft`) — N4, AMT-53. A length mismatch means the whole value
   * has a different shape than the template: Steuernummer length and grouping
   * vary by Bundesland and this project has not verified the twelve
   * registered rows against an authoritative source per Land, the same
   * caveat N2 carries for the Land tables, so that alone is not hard evidence
   * the value is wrong. A wrong character in a value that is otherwise the
   * template's exact length and shape is what OCR damage looks like, and
   * stays hard — demoting it would blind the check exactly where it earns
   * its keep. Meaningless when `passed` is true.
   */
  severity: 'hard' | 'soft';
}

/** What a template character demands, phrased for a human. */
function expectationAt(templateChar: string): string {
  return templateChar === '#' ? 'a digit' : `"${templateChar}" or a space`;
}

function matchesTemplateChar(templateChar: string, actual: string): boolean {
  if (templateChar === '#') return /^\d$/.test(actual);
  // `golden/CONVENTIONS.md` rule 2: a separator may be printed as a space, and
  // the value is kept verbatim either way.
  return actual === templateChar || actual === ' ';
}

export function describeFormat(format: AktenzeichenFormat): string {
  return `${format.description} (${format.template.replace(/#/g, 'N')})`;
}

/**
 * Check a value against a template. Reports the *first* violating position,
 * because that is the one a reader looks at.
 */
export function checkAgainstTemplate(value: string, format: AktenzeichenFormat): FormatCheckResult {
  const template = format.template;
  const expected = describeFormat(format);

  if (value === '') {
    return {
      passed: false,
      reason: 'no Aktenzeichen was extracted',
      position: null,
      expected,
      severity: 'hard',
    };
  }

  if (value.length !== template.length) {
    return {
      passed: false,
      reason:
        `Aktenzeichen "${value}" is ${value.length} characters, but this authority uses ` +
        `${template.length}: ${expected}`,
      position: value.length < template.length ? value.length + 1 : template.length + 1,
      expected,
      severity: 'soft',
    };
  }

  for (let i = 0; i < template.length; i++) {
    const want = template[i]!;
    const got = value[i]!;
    if (matchesTemplateChar(want, got)) continue;
    return {
      passed: false,
      reason:
        `Aktenzeichen "${value}" is malformed at position ${i + 1}: expected ${expectationAt(want)}, ` +
        `found "${got}". Format is ${expected}`,
      position: i + 1,
      expected,
      severity: 'hard',
    };
  }

  return {
    passed: true,
    reason: `Aktenzeichen "${value}" matches ${expected}`,
    position: null,
    expected,
    severity: 'hard',
  };
}

/**
 * Check an extracted Aktenzeichen against its issuing authority's format. With
 * no authority resolved there is no pattern to check against, and saying so is
 * more useful than inventing one.
 */
export function checkAktenzeichen(
  value: string,
  authority: Authority | undefined,
): FormatCheckResult {
  if (authority === undefined) {
    return {
      passed: false,
      reason:
        'the issuing authority could not be resolved, so there is no Aktenzeichen format to ' +
        'check against',
      position: null,
      expected: 'unknown — authority unresolved',
      // Not reached via runChecks (it only calls this once an authority is
      // resolved); a caller asking anyway gets a fail-safe default.
      severity: 'hard',
    };
  }
  return checkAgainstTemplate(value, authority.aktenzeichen);
}
