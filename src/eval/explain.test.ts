import { afterEach, describe, expect, it, vi } from 'vitest';
import { rulesScoreOnly } from '../confidence/signals.ts';
import { explainLines } from './explain.ts';
import { readAllResults } from '../extract/results.ts';
import { toAscii } from '../meta/output-encoding.ts';

/** F8 spec rule 6 and F8.S3 — the derivation, inspectable without reading source. */

const RESULTS = readAllResults();
const held = RESULTS.filter((r) => r.gate_decision === 'needs_review');
const passed = RESULTS.filter((r) => r.gate_decision === 'auto');

describe('the explain view', () => {
  it('has both kinds of document to explain', () => {
    expect(held.length).toBeGreaterThan(0);
    expect(passed.length).toBeGreaterThan(0);
  });

  it('prints the statutory trace with a provision on every step', () => {
    const tax = passed.find((r) => r.doctype === 'grundsteuer_messbetrag')!;
    const lines = explainLines(tax);

    expect(lines.length).toBeGreaterThanOrEqual(8);
    expect(lines.join('\n')).toContain('§ 355');
    for (const step of tax.steps) {
      expect(lines.some((line) => line.includes(`[${step.provision}]`))).toBe(true);
      expect(lines.some((line) => line.includes(step.output))).toBe(true);
    }
  });

  it('numbers the steps in order', () => {
    const tax = passed.find((r) => r.doctype === 'grundsteuer_messbetrag')!;
    const numbered = explainLines(tax).filter((line) => /^ {2}\d+\. \[/.test(line));
    expect(numbered).toHaveLength(tax.steps.length);
    numbered.forEach((line, index) => expect(line.trimStart().startsWith(`${index + 1}.`)).toBe(true));
  });

  it('cites the municipal provisions on a municipal document', () => {
    const municipal = passed.find((r) => r.doctype === 'kommunal_gebuehren');
    if (municipal === undefined) return;
    const text = explainLines(municipal).join('\n');
    expect(text).toContain('VwGO');
    expect(text).not.toContain('§ 355');
  });

  it('prints the three signals and marks the lowest', () => {
    const text = explainLines(passed[0]!).join('\n');
    expect(text).toContain('signals');
    for (const name of ['ocr', 'schema', 'rules']) expect(text).toContain(name);
    expect(text).toContain('← lowest');
    expect(text).toContain('minimum');
  });

  it('names the gate decision on exactly one line, for every held document', () => {
    // The mechanical form is `pnpm explain <held-doc-id> | grep -c needs_review` → 1.
    for (const result of held) {
      const hits = explainLines(result).filter((line) => line.includes('needs_review'));
      expect(hits).toHaveLength(1);
      expect(hits[0]).toContain('gate:');
    }
  });

  it('names the failing signal and the failing check on a held document', () => {
    for (const result of held.slice(0, 5)) {
      const text = explainLines(result).join('\n');
      expect(text).toMatch(/lowest signals? (ocr|schema|rules)/);
      expect(text).toContain('failing check:');
      expect(text).toMatch(/FAIL /);
    }
  });

  // AMT-64 / BL-C8: a tie in the underlying signals must mark every tied row,
  // not just the first by key order.
  it('marks every tied signal in the signals block', () => {
    const tied = { ...held[0]!, signals: { ocr: 0.3, schema: 0.95, rules: rulesScoreOnly(0.3) } };
    const lines = explainLines(tied);
    const markedRows = lines.filter((line) => line.includes('← lowest'));
    expect(markedRows).toHaveLength(2);
    expect(markedRows.some((line) => line.trim().startsWith('ocr'))).toBe(true);
    expect(markedRows.some((line) => line.trim().startsWith('rules'))).toBe(true);
  });

  it('says so plainly when a document produced no fields at all', () => {
    const empty = RESULTS.find((r) => r.fields === null);
    expect(empty).toBeDefined();
    expect(explainLines(empty!).join('\n')).toContain('nothing was extracted');
  });

  it('records where every value was found on the page', () => {
    const text = explainLines(passed[0]!).join('\n');
    expect(text).toMatch(/chars \d+\.\.\d+/);
  });
});

/**
 * AMT-61 / BL-A1 — the centrepiece verification. `toAscii` is applied here by
 * the test, exactly as `guard()` applies it at the write boundary on a
 * non-TTY Windows capture, over the *real* corpus rather than hand-picked
 * strings — so this holds the whole fix honest instead of testing the
 * mapping table back at itself.
 */
describe('ASCII rendering of the explain view', () => {
  it('is pure ASCII once transliterated, for every line of every real result', () => {
    for (const result of RESULTS) {
      for (const line of explainLines(result).map(toAscii)) {
        // eslint-disable-next-line no-control-regex -- \x00 is the deliberate lower bound of "is this ASCII", not a stray control character.
        expect(line).toMatch(/^[\x00-\x7F]*$/);
      }
    }
  });

  it('renders the concrete substitutions on a real tax document', () => {
    const tax = passed.find(
      (r) => r.doctype === 'grundsteuer_messbetrag' && r.fields?.issuing_authority?.value.includes('München'),
    );
    expect(tax).toBeDefined();
    const text = explainLines(tax!).map(toAscii).join('\n');

    expect(text).toContain('Par. 355 Abs. 1 AO');
    expect(text).toContain('Muenchen');
    expect(text).not.toMatch(/[§→←]/);
    expect(text).toMatch(/^ {7}> /m); // a step's "-> next state" continuation line
    expect(text).toContain('< lowest'); // the signals section's lowest-signal marker
  });

  /** The 32 fixed columns + 46 budget A3/AMT-121 established — src/eval/explain.ts:8. */
  function namedBlock(lines: string[], header: string): string[] {
    const start = lines.indexOf(header) + 1;
    const end = lines.indexOf('', start);
    return lines.slice(start, end === -1 ? undefined : end);
  }

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('keeps the fields and checks blocks within 80 columns on an ASCII-encoding run', () => {
    // Real ASCII mode, not a post-hoc toAscii() over UTF-8 output — fieldLine/oneLine
    // only pre-render on an actual ASCII run (see their own docs for why: doing it
    // unconditionally mangled a merely-long, UTF-8-mode `gate_reason` for real, caught
    // via the operator console's `pnpm queue` child).
    vi.stubEnv('OUTPUT_ENCODING', 'ascii');
    for (const result of RESULTS) {
      const lines = explainLines(result).map(toAscii); // idempotent — already rendered
      for (const line of [...namedBlock(lines, 'fields'), ...namedBlock(lines, 'checks')]) {
        expect(line.length).toBeLessThanOrEqual(80);
      }
    }
  });

  it('leaves a UTF-8 run alone even when a field or reason needs truncating', () => {
    // The regression this guards: an unconditional rendered-length fallback would
    // ASCII-mangle a long value on a UTF-8 run too, even though guard() never
    // transliterates anything on that run — real for at least one real result
    // (a gate_reason over the 132-char default limit), not a contrived string.
    vi.stubEnv('OUTPUT_ENCODING', 'utf8');
    const withUmlaut = RESULTS.find((r) =>
      Object.values(r.fields ?? {}).some((f) => /[äöüßÄÖÜ§]/.test(f.value)),
    );
    expect(withUmlaut).toBeDefined();
    const text = explainLines(withUmlaut!).join('\n');
    expect(text).toMatch(/[äöüßÄÖÜ§]/);
    expect(text).not.toContain('Par.');
  });
});
