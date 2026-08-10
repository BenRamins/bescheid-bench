import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PUBLIC_ROOT } from './server.ts';

/**
 * `src/console/reset-warning.test.ts` — AMT-125's CI-durable half.
 *
 * The `reset` command's warning sentence is duplicated by hand across two
 * files: `index.html`'s corpus-card paragraph and `index.js`'s
 * `FIELD_TEMPLATES.reset` runtime string (there is no bundler here to share
 * one source of truth across markup and script — see `index.js`'s own header
 * comment). This file is a text-equality guard against the two copies
 * silently diverging, nothing more.
 *
 * Serial by glob inheritance — `vitest.config.ts`'s `SERIAL_TESTS` glob
 * `'src/console/**\/*.test.ts'` already covers this file; no config edit.
 * Needs no fixture tree, no `$DATA_DIR`, no running server, no `vi.stubEnv`:
 * both files are read as plain text off disk.
 *
 * Deliberately NOT asserted here, mirroring `sweep-view.test.ts`:19-21's
 * precedent of declaring a client-JS/CSS concern out of scope rather than
 * silently skipping it:
 * - Class parity (`note` vs `warn`) — an observed asymmetry, not pinned as a
 *   regression. Recorded in the reset dual-path findings note.
 * - Near-miss behaviour (`--Yes`, `-yes`, a trailing space) — DOM `disabled`
 *   state needs a real browser; see the same findings file.
 * - Rendering — this file never touches `innerHTML` or the DOM, only the
 *   `FIELD_TEMPLATES.reset` string exactly as `renderFields()` would build it.
 */

class WarningExtractionFailed extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WarningExtractionFailed';
  }
}

const htmlSource = readFileSync(join(PUBLIC_ROOT, 'index.html'), 'utf8');
const jsSource = readFileSync(join(PUBLIC_ROOT, 'index.js'), 'utf8');

// ---- Extraction helpers -----------------------------------------------------

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count++;
    index = haystack.indexOf(needle, index + 1);
  }
  return count;
}

/** Slices strictly between two anchors, each required to occur exactly once in `source`. */
function sliceUnique(source: string, startAnchor: string, endAnchor: string): string {
  const startCount = countOccurrences(source, startAnchor);
  if (startCount !== 1) {
    throw new WarningExtractionFailed(
      `anchor ${JSON.stringify(startAnchor)}: expected exactly 1 occurrence, found ${startCount}`,
    );
  }
  const endCount = countOccurrences(source, endAnchor);
  if (endCount !== 1) {
    throw new WarningExtractionFailed(
      `anchor ${JSON.stringify(endAnchor)}: expected exactly 1 occurrence, found ${endCount}`,
    );
  }
  const start = source.indexOf(startAnchor) + startAnchor.length;
  const end = source.indexOf(endAnchor);
  return source.slice(start, end);
}

const PARAGRAPH_PATTERN = /<p[^>]*>([\s\S]*?)<\/p>/g;

/** The text content of the sole `<p>` in `region`. Throws unless there is exactly one. */
function onlyParagraphText(region: string): string {
  const matches = Array.from(region.matchAll(PARAGRAPH_PATTERN));
  if (matches.length !== 1) {
    throw new WarningExtractionFailed(`expected exactly one <p> in region, found ${matches.length}`);
  }
  const text = matches[0]?.[1];
  if (text === undefined) {
    throw new WarningExtractionFailed('the sole <p> match captured no group 1');
  }
  return text;
}

const STRING_LITERAL_PATTERN = /'([^']*)'/g;

/** Rebuilds the runtime string a `'a' + 'b' + 'c'` source expression evaluates to. */
function collectSingleQuotedLiterals(source: string): string {
  return Array.from(source.matchAll(STRING_LITERAL_PATTERN), (m) => m[1] ?? '').join('');
}

/** So file bytes equal what a browser reports as `textContent`. */
function assertFidelity(text: string, label: string): void {
  if (text.includes('<')) {
    throw new WarningExtractionFailed(`${label}: extracted text contains "<" — nested markup was captured`);
  }
  if (text.includes('&')) {
    throw new WarningExtractionFailed(`${label}: extracted text contains "&" — decode entities before comparing`);
  }
  if (text !== text.trim()) {
    throw new WarningExtractionFailed(`${label}: extracted text has leading/trailing whitespace`);
  }
  if (/[\n\r\v\f]/.test(text)) {
    throw new WarningExtractionFailed(`${label}: extracted text contains vertical whitespace`);
  }
  if (/\s{2,}/.test(text)) {
    throw new WarningExtractionFailed(`${label}: extracted text contains doubled whitespace`);
  }
}

// ---- The two real regions ----------------------------------------------------

// index.html: the corpus card's own paragraph, between two anchors that each
// occur exactly once in the file.
const HTML_START_ANCHOR = '<p class="lbl">Reset</p>';
const HTML_END_ANCHOR = '<input id="corpus-reset-yes"';

// index.js: FIELD_TEMPLATES.reset. Scoped in two nested passes because
// `'\n  reset:'` alone is not unique in the whole file — COMMAND_FIELDS
// carries its own `reset:` key above FIELD_TEMPLATES — so the object body is
// isolated first, and only then is the `reset` entry sliced out of it.
const FIELD_TEMPLATES_START_ANCHOR = 'var FIELD_TEMPLATES = {';
const FIELD_TEMPLATES_END_ANCHOR = 'var DOC_ID_PATTERN';
const RESET_ENTRY_START_ANCHOR = '\n  reset:';
const RESET_ENTRY_END_ANCHOR = '\n};';

function extractHtmlWarningRegion(html: string): string {
  return sliceUnique(html, HTML_START_ANCHOR, HTML_END_ANCHOR);
}

function extractJsWarningTemplate(js: string): string {
  const fieldTemplatesRegion = sliceUnique(js, FIELD_TEMPLATES_START_ANCHOR, FIELD_TEMPLATES_END_ANCHOR);
  const resetEntryRaw = sliceUnique(fieldTemplatesRegion, RESET_ENTRY_START_ANCHOR, RESET_ENTRY_END_ANCHOR);
  if (resetEntryRaw.includes('\\')) {
    throw new WarningExtractionFailed(
      'FIELD_TEMPLATES.reset raw entry contains a backslash — a naive single-quote-literal join cannot represent an escape safely',
    );
  }
  return collectSingleQuotedLiterals(resetEntryRaw);
}

// ---- Tests --------------------------------------------------------------------

describe('reset warning text — index.html vs index.js', () => {
  it('the extracted warning text is identical between the two surfaces', () => {
    const htmlText = onlyParagraphText(extractHtmlWarningRegion(htmlSource));
    const jsText = onlyParagraphText(extractJsWarningTemplate(jsSource));

    assertFidelity(htmlText, 'index.html');
    assertFidelity(jsText, 'index.js (FIELD_TEMPLATES.reset)');

    expect(jsText).toBe(htmlText);
  });

  // ---- Non-vacuity ----------------------------------------------------------

  it('non-vacuity 1: positive sentinel — both texts name $DATA_DIR and are non-trivially long', () => {
    const htmlText = onlyParagraphText(extractHtmlWarningRegion(htmlSource));
    const jsText = onlyParagraphText(extractJsWarningTemplate(jsSource));

    expect(htmlText).toContain('$DATA_DIR');
    expect(htmlText.length).toBeGreaterThan(20);
    expect(jsText).toContain('$DATA_DIR');
    expect(jsText.length).toBeGreaterThan(20);
  });

  it('non-vacuity 2: each region provably landed on the reset surface, not some other paragraph', () => {
    const htmlRegion = extractHtmlWarningRegion(htmlSource);
    const jsTemplate = extractJsWarningTemplate(jsSource);

    expect(htmlRegion).toContain('for="corpus-reset-yes"');
    expect(jsTemplate).toContain('id="f-yes"');
  });

  it('non-vacuity 3: region scoping is doing real work — an unscoped whole-file search would be ambiguous', () => {
    const wholeFileParagraphCount = countOccurrences(htmlSource, '<p');
    const wholeFileNoteClassCount = countOccurrences(htmlSource, 'class="note"');

    expect(wholeFileParagraphCount).toBeGreaterThan(1);
    expect(wholeFileNoteClassCount).toBeGreaterThan(1);
  });

  it('non-vacuity 4: the exactly-one rule fires loudly rather than silently taking matches[0]', () => {
    expect(() => sliceUnique('no anchor in here', 'START', 'END')).toThrow(WarningExtractionFailed);
    expect(() => sliceUnique('STARTaSTARTbENDc', 'START', 'END')).toThrow(WarningExtractionFailed);
    expect(() => onlyParagraphText('<p>a</p><p>b</p>')).toThrow(WarningExtractionFailed);
    expect(() => onlyParagraphText('no paragraph in here')).toThrow(WarningExtractionFailed);
  });
});
