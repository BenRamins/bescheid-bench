/**
 * ASCII-safe rendering for captured stdout/stderr — AMT-61 / BL-A1.
 *
 * On Windows, piping or capturing CLI output (as opposed to an interactive
 * console, which libuv writes via `WriteConsoleW`) mangles every non-ASCII
 * byte at the active code page. `resolveOutputEncoding` decides whether a
 * given run should render ASCII; `toAscii` does the rendering. Every
 * parameter is injectable so both unit-test without touching the real
 * process — this repo's convention is that no test spawns a CLI.
 */

export type OutputEncoding = 'utf8' | 'ascii';

/**
 * Precedence: `--ascii`/`--utf8` flag > `OUTPUT_ENCODING` env > auto-detect.
 * Auto-detect fires only for `win32` with a non-interactive stdout — a
 * console window writes through `WriteConsoleW` regardless of code page, so
 * the breakage begins only once stdout is a pipe, a capture, or a redirect.
 */
export function resolveOutputEncoding(
  argv: readonly string[] = process.argv,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  isTty: boolean = process.stdout.isTTY === true,
): OutputEncoding {
  if (argv.includes('--ascii')) return 'ascii';
  if (argv.includes('--utf8')) return 'utf8';
  if (env.OUTPUT_ENCODING === 'ascii') return 'ascii';
  if (env.OUTPUT_ENCODING === 'utf8') return 'utf8';
  return platform === 'win32' && !isTty ? 'ascii' : 'utf8';
}

/** Single-character substitutions — `toAscii(c).length === 1` for every match. */
const LENGTH_PRESERVING: ReadonlyArray<readonly [RegExp, string]> = [
  [/[‐-―]/g, '-'], // U+2010 HYPHEN .. U+2015 HORIZONTAL BAR, includes – and —
  [/→/g, '>'],
  [/←/g, '<'],
  [/·/g, '*'],
  [/[’‘]/g, "'"],
  [/[“”]/g, '"'],
  [/µ/g, 'u'],
];

/** Growing, load-bearing substitutions — must run before the NFD catch-all below. */
const GROWING: ReadonlyArray<readonly [RegExp, string]> = [
  [/§/g, 'Par.'],
  [/ä/g, 'ae'],
  [/ö/g, 'oe'],
  [/ü/g, 'ue'],
  [/Ä/g, 'Ae'],
  [/Ö/g, 'Oe'],
  [/Ü/g, 'Ue'],
  [/ß/g, 'ss'],
  [/…/g, '...'],
];

/**
 * Idempotent by construction — the result is pure ASCII, so re-applying it
 * is a no-op. `explain.ts` and `cli.ts`'s `oneLine` lean on this: they
 * render early to measure a column budget correctly, then `guard()` renders
 * the whole line again at the write boundary without double-mangling it.
 *
 * Order matters: the explicit umlaut/`ß`/`§` table must run before the NFD
 * catch-all, or decomposition would strip their combining marks first and
 * silently fall back to the bare base letter instead of the German digraph.
 * Anything still non-ASCII after that — a character this table failed to
 * enumerate — becomes a visible `?` rather than vanishing.
 */
export function toAscii(text: string): string {
  let result = text;
  for (const [pattern, replacement] of LENGTH_PRESERVING) result = result.replace(pattern, replacement);
  for (const [pattern, replacement] of GROWING) result = result.replace(pattern, replacement);
  result = result.normalize('NFD').replace(/\p{M}/gu, '');
  // `u` flag: an astral character (an emoji, say) is a surrogate *pair* without
  // it, matching twice and printing `??` for what a reader sees as one glyph.
  // eslint-disable-next-line no-control-regex -- \x00 is the deliberate lower bound of "is this ASCII", not a stray control character.
  return result.replace(/[^\x00-\x7F]/gu, '?');
}

let cachedEncoding: OutputEncoding | undefined;

/** Memoised `resolveOutputEncoding()` over the real process — the hot path `guard()` calls on every write. */
export function activeEncoding(): OutputEncoding {
  if (cachedEncoding === undefined) cachedEncoding = resolveOutputEncoding();
  return cachedEncoding;
}
