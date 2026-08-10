import { fromGerman } from '../rules/dates.ts';
import { AUTHORITIES, normaliseAuthority } from '../rules/authorities.ts';
import type { JsonSchema } from './types.ts';

/**
 * The deterministic responder behind `FixtureAdapter`'s derived mode.
 *
 * F5.S1's fallback: when Ollama is unreachable, `FixtureAdapter` carries the
 * whole run. Recorded fixtures cover the prompts the suite exercises, but the
 * corpus has 51 documents and nobody recorded a fixture for each — so unrecorded
 * prompts are answered here, by rule, from the document text in the prompt.
 *
 * **This is not a model.** Every result it produces is stamped
 * `fixture:derived`, the run log says so, and the honest consequence is
 * recorded there too: extraction logic, validation, the deadline engine, the
 * gate and every metric stay real, but extraction *quality* becomes unmeasured.
 * Restoring it is the single most important thing for run 2.
 *
 * It is deliberately literal — anchored on the labels a Bescheid prints — so it
 * cannot flatter itself. Where an anchor is missing it returns an empty string
 * and lets the schema and the format check reject the document, which is the
 * same path a bad model answer would take.
 */

// The gap between label and value is bounded, and the `:` is folded into a
// single character class. Written as `\s*:?\s*`, the two adjacent quantifiers
// can split a whitespace run in a quadratic number of ways, so every failing
// match position re-does the work: measured on this machine, 16k of whitespace
// after the literal `Aktenzeichen` took 225 ms and 64k took 2179 ms. These run
// against whole-document OCR text.
const AKTENZEICHEN_LABEL = /Aktenzeichen[ \t]{0,8}:?[ \t]{0,8}([0-9][0-9\s/-]{6,})/i;
const BESCHEIDDATUM_LABEL = /Bescheiddatum[ \t]{0,8}:?[ \t]{0,8}(\d{1,2}\.\s*\d{1,2}\.\s*\d{4})/i;

export interface DerivedFields {
  issuing_authority: string;
  aktenzeichen: string;
  bescheid_date: string;
}

/**
 * The authority as printed, including its department suffix when the letterhead
 * carries one — `golden/CONVENTIONS.md` rule 1.
 */
export function deriveAuthority(text: string): string {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

  for (const [index, line] of lines.entries()) {
    const known = AUTHORITIES.find((authority) =>
      normaliseAuthority(line).startsWith(normaliseAuthority(authority.name)),
    );
    if (known === undefined) continue;

    // A department suffix may sit on the same line or wrap onto the next.
    if (normaliseAuthority(line) !== normaliseAuthority(known.name)) return line;
    const next = lines[index + 1];
    if (next !== undefined && normaliseAuthority(next) === normaliseAuthority(known.department)) {
      return `${known.name} - ${known.department}`;
    }
    return line;
  }
  return '';
}

/** Verbatim, spaces and all — `golden/CONVENTIONS.md` rule 2. */
export function deriveAktenzeichen(text: string): string {
  const match = AKTENZEICHEN_LABEL.exec(text);
  return match?.[1]?.replace(/\s+$/, '') ?? '';
}

/**
 * The date adjacent to the letterhead, never `Fällig am` —
 * `golden/CONVENTIONS.md` rule 3. Returned in the German form the page prints;
 * normalisation to ISO is the extractor's job, so a non-date still reaches the
 * schema and is rejected there rather than being silently repaired here.
 */
export function deriveBescheidDate(text: string): string {
  const labelled = BESCHEIDDATUM_LABEL.exec(text);
  if (labelled?.[1] !== undefined) return labelled[1].replace(/\s+/g, '');

  // No labelled Bescheiddatum: take the first date that is not a payment date.
  for (const line of text.split('\n')) {
    if (/Fällig|faellig|Zahlungsziel/i.test(line)) continue;
    const date = /(\d{1,2}\.\s*\d{1,2}\.\s*\d{4})/.exec(line);
    if (date?.[1] !== undefined && fromGerman(date[1]) !== null) return date[1].replace(/\s+/g, '');
  }
  return '';
}

export function deriveFields(text: string): DerivedFields {
  return {
    issuing_authority: deriveAuthority(text),
    aktenzeichen: deriveAktenzeichen(text),
    bescheid_date: deriveBescheidDate(text),
  };
}

/**
 * Answer an arbitrary schema from the document text, filling only the properties
 * the derivation knows how to anchor. Anything else comes back as an empty
 * string, a zero or false, so the schema layer sees a well-shaped object and the
 * rule layer sees an obviously unusable value.
 */
export function deriveResponse(schema: JsonSchema, document: string): Record<string, unknown> {
  const properties = (schema.properties ?? {}) as Record<string, { type?: string }>;
  const derived = deriveFields(document);
  const out: Record<string, unknown> = {};

  for (const [name, definition] of Object.entries(properties)) {
    if (name in derived) {
      out[name] = derived[name as keyof DerivedFields];
      continue;
    }
    switch (definition.type) {
      case 'number':
      case 'integer':
        out[name] = 0;
        break;
      case 'boolean':
        out[name] = true;
        break;
      case 'array':
        out[name] = [];
        break;
      case 'object':
        out[name] = {};
        break;
      default:
        out[name] = '';
    }
  }
  return out;
}
