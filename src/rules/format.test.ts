import { describe, expect, it } from 'vitest';
import { FormatCheckFailed, checkAgainstTemplate, checkAktenzeichen } from './format.ts';
import { resolveAuthority } from './authorities.ts';

/**
 * F7 spec rule 1 and acceptance criterion 1: a character violating the pattern
 * is rejected **with the offending position in the message**.
 */

const STEUERNUMMER = { template: '###/###/#####', description: 'Steuernummer' };
const KOMMUNAL = { template: '##-####-####', description: 'Kassenzeichen' };

describe('the canonical OCR damage', () => {
  // Acceptance criterion 1.
  it('rejects an O where a digit belongs and names the character position', () => {
    const result = checkAgainstTemplate('143/271/5O815', STEUERNUMMER);

    expect(result.passed).toBe(false);
    expect(result.position).toBe(10);
    expect(result.reason).toContain('position 10');
    expect(result.reason).toContain('expected a digit');
    expect(result.reason).toContain('"O"');
  });

  it('reports the first violation when there are several', () => {
    const result = checkAgainstTemplate('l43/27l/5O815', STEUERNUMMER);
    expect(result.position).toBe(1);
    expect(result.reason).toContain('position 1');
  });

  it('rejects an l where a digit belongs', () => {
    const result = checkAgainstTemplate('143/27l/50815', STEUERNUMMER);
    expect(result.passed).toBe(false);
    expect(result.position).toBe(7);
  });

  // N4 (AMT-53): a same-length character mismatch is what real OCR damage
  // looks like, so it stays a hard failure — the split this finding asked for
  // is about a *different* kind of mismatch, tested below.
  it('rates a same-length character mismatch hard', () => {
    expect(checkAgainstTemplate('143/271/5O815', STEUERNUMMER).severity).toBe('hard');
  });
});

// N4 (AMT-53): being one of the twelve registered authorities used to be worse
// than being outside the registry, because every real Aktenzeichen whose
// grouping differed from the single template on file — the value simply has a
// different shape, not a corrupted one — hard-failed exactly like OCR damage.
describe('a value shaped differently than the one template on file (N4, AMT-53)', () => {
  it('rates a shorter real grouping soft, not hard', () => {
    const result = checkAgainstTemplate('22/815/04711', STEUERNUMMER);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('soft');
  });

  it('rates a longer real grouping soft, not hard', () => {
    const result = checkAgainstTemplate('9143/512/00815', STEUERNUMMER);
    expect(result.passed).toBe(false);
    expect(result.severity).toBe('soft');
  });

  it('still rates a missing value hard — an empty extraction is not a grouping question', () => {
    expect(checkAgainstTemplate('', STEUERNUMMER).severity).toBe('hard');
  });
});

describe('separators', () => {
  it('accepts the canonical separator', () => {
    expect(checkAgainstTemplate('143/271/50815', STEUERNUMMER).passed).toBe(true);
    expect(checkAgainstTemplate('42-0471-1220', KOMMUNAL).passed).toBe(true);
  });

  it('accepts a space where the document printed one', () => {
    // golden/CONVENTIONS.md rule 2: real notices print both, and the value is
    // kept verbatim either way.
    expect(checkAgainstTemplate('143 271 50815', STEUERNUMMER).passed).toBe(true);
    expect(checkAgainstTemplate('42 0471 1220', KOMMUNAL).passed).toBe(true);
  });

  it('rejects a separator that belongs to a different authority format', () => {
    const result = checkAgainstTemplate('143-271-50815', STEUERNUMMER);
    expect(result.passed).toBe(false);
    expect(result.position).toBe(4);
    expect(result.reason).toContain('"/" or a space');
  });
});

describe('length', () => {
  it('rejects a value that is too short and points past its end', () => {
    const result = checkAgainstTemplate('143/271', STEUERNUMMER);
    expect(result.passed).toBe(false);
    expect(result.position).toBe(8);
    expect(result.reason).toContain('7 characters');
  });

  it('rejects a value that is too long', () => {
    expect(checkAgainstTemplate('143/271/508159', STEUERNUMMER).passed).toBe(false);
  });

  it('rejects an empty value with a reason rather than a position', () => {
    const result = checkAgainstTemplate('', STEUERNUMMER);
    expect(result.passed).toBe(false);
    expect(result.position).toBeNull();
    expect(result.reason).not.toBe('');
  });
});

describe('per-authority patterns', () => {
  it('checks a Finanzamt Aktenzeichen against the Steuernummer format', () => {
    const authority = resolveAuthority('Finanzamt München')!;
    expect(checkAktenzeichen('068/297/43699', authority).passed).toBe(true);
    expect(checkAktenzeichen('42-0471-1220', authority).passed).toBe(false);
  });

  it('checks a municipal Aktenzeichen against the Kassenzeichen format', () => {
    const authority = resolveAuthority('Stadt Leipzig')!;
    expect(checkAktenzeichen('42-0471-1220', authority).passed).toBe(true);
    expect(checkAktenzeichen('068/297/43699', authority).passed).toBe(false);
  });

  it('says so rather than inventing a pattern when the authority is unresolved', () => {
    const result = checkAktenzeichen('068/297/43699', undefined);
    expect(result.passed).toBe(false);
    expect(result.reason).toContain('could not be resolved');
    expect(result.expected).toContain('unresolved');
  });

  it('always explains itself, passing or failing', () => {
    expect(checkAgainstTemplate('143/271/50815', STEUERNUMMER).reason).not.toBe('');
    expect(checkAgainstTemplate('143/271/5O815', STEUERNUMMER).reason).not.toBe('');
  });
});

describe('FormatCheckFailed', () => {
  it('carries the position and the expectation', () => {
    const error = new FormatCheckFailed('malformed at position 10', 10, 'Steuernummer');
    expect(error.name).toBe('FormatCheckFailed');
    expect(error.position).toBe(10);
    expect(error.expected).toBe('Steuernummer');
  });
});
