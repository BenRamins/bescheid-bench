import { describe, expect, it } from 'vitest';
import { resolveOutputEncoding, toAscii } from './output-encoding.ts';

/** AMT-61 / BL-A1 — every parameter injected, so this never touches the real process. */

interface Case {
  name: string;
  argv?: string[];
  env?: NodeJS.ProcessEnv;
  platform?: string;
  isTty?: boolean;
  expected: 'utf8' | 'ascii';
}

describe('resolveOutputEncoding', () => {
  const CASES: Case[] = [
    { name: 'win32, piped — the auto-detect trigger', platform: 'win32', isTty: false, expected: 'ascii' },
    { name: 'win32, interactive — WriteConsoleW bypasses the code page', platform: 'win32', isTty: true, expected: 'utf8' },
    { name: 'linux, piped — not the auto-detect platform', platform: 'linux', isTty: false, expected: 'utf8' },
    { name: 'darwin, interactive', platform: 'darwin', isTty: true, expected: 'utf8' },
    {
      name: '--ascii flag beats a platform that would not otherwise trigger',
      argv: ['node', 'script.js', '--ascii'],
      platform: 'linux',
      isTty: true,
      expected: 'ascii',
    },
    {
      name: '--utf8 flag beats win32-piped auto-detect',
      argv: ['node', 'script.js', '--utf8'],
      platform: 'win32',
      isTty: false,
      expected: 'utf8',
    },
    {
      name: 'OUTPUT_ENCODING=ascii env beats a platform that would not otherwise trigger',
      env: { OUTPUT_ENCODING: 'ascii' },
      platform: 'linux',
      isTty: true,
      expected: 'ascii',
    },
    {
      name: 'OUTPUT_ENCODING=utf8 env beats win32-piped auto-detect',
      env: { OUTPUT_ENCODING: 'utf8' },
      platform: 'win32',
      isTty: false,
      expected: 'utf8',
    },
    {
      name: 'a flag beats env when both are present',
      argv: ['node', 'script.js', '--utf8'],
      env: { OUTPUT_ENCODING: 'ascii' },
      platform: 'win32',
      isTty: false,
      expected: 'utf8',
    },
    {
      name: 'an OUTPUT_ENCODING value that names neither mode falls through to auto-detect',
      env: { OUTPUT_ENCODING: 'latin1' },
      platform: 'win32',
      isTty: false,
      expected: 'ascii',
    },
  ];

  it.each(CASES)('$name', ({ argv = ['node', 'script.js'], env = {}, platform = 'linux', isTty = true, expected }) => {
    expect(resolveOutputEncoding(argv, env, platform, isTty)).toBe(expected);
  });
});

describe('toAscii — length-preserving substitutions', () => {
  it.each([
    ['‐', '-'], // U+2010 HYPHEN
    ['‑', '-'], // U+2011 NON-BREAKING HYPHEN
    ['‒', '-'], // U+2012 FIGURE DASH
    ['–', '-'], // U+2013 EN DASH
    ['—', '-'], // U+2014 EM DASH
    ['―', '-'], // U+2015 HORIZONTAL BAR
    ['→', '>'],
    ['←', '<'],
    ['·', '*'],
    ['’', "'"],
    ['‘', "'"],
    ['“', '"'],
    ['”', '"'],
    ['µ', 'u'],
  ])('renders %j as %j, one character for one character', (input, expected) => {
    expect(toAscii(input)).toBe(expected);
    expect(toAscii(input).length).toBe(1);
  });
});

describe('toAscii — growing, load-bearing substitutions', () => {
  it.each([
    ['§', 'Par.'],
    ['ä', 'ae'],
    ['ö', 'oe'],
    ['ü', 'ue'],
    ['Ä', 'Ae'],
    ['Ö', 'Oe'],
    ['Ü', 'Ue'],
    ['ß', 'ss'],
    ['…', '...'],
  ])('renders %j as %j', (input, expected) => {
    expect(toAscii(input)).toBe(expected);
  });

  it('renders a real sentence exactly, umlauts and § intact through the growth', () => {
    expect(toAscii('Finanzamt München § 355 — Frist beträgt 4 Tage…')).toBe(
      'Finanzamt Muenchen Par. 355 - Frist betraegt 4 Tage...',
    );
  });
});

describe('toAscii — the NFD catch-all', () => {
  it('decomposes an accented letter this table does not enumerate to its bare base letter', () => {
    expect(toAscii('café')).toBe('cafe');
    expect(toAscii('naïve')).toBe('naive');
  });

  it('turns a character with no decomposition into one visible ?, never nothing', () => {
    expect(toAscii('total: €50')).toBe('total: ?50');
    expect(toAscii('party 🎉 time')).toBe('party ? time'); // astral — a surrogate pair, still one ?
  });

  it('never leaves any non-ASCII byte in the output', () => {
    const sample = 'München § Straße – Café → Übergabe … 🎉 €';
    // eslint-disable-next-line no-control-regex -- \x00 is the deliberate lower bound of "is this ASCII", not a stray control character.
    expect(toAscii(sample)).toMatch(/^[\x00-\x7F]*$/);
  });
});

describe('toAscii — idempotence', () => {
  it.each([
    'plain ascii, nothing to do here',
    'Finanzamt München § 355 — Frist beträgt 4 Tage…',
    'café naïve 🎉 total: €50',
    '',
  ])('toAscii(toAscii(%j)) === toAscii(%j)', (sample) => {
    const once = toAscii(sample);
    expect(toAscii(once)).toBe(once);
  });
});
