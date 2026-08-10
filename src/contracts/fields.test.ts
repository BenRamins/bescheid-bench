import { describe, expect, it } from 'vitest';
import {
  FIELDS_JSON_SCHEMA,
  FIELD_NAMES,
  FieldsSchema,
  RAW_FIELDS,
  normaliseBescheidDate,
} from './fields.ts';

/**
 * F5.S2.T1 — one declaration, two derivations. The JSON Schema the model is
 * constrained by and the zod validation its answer must survive come from the
 * same source, so they cannot drift.
 */

const VALID = {
  issuing_authority: 'Finanzamt München',
  aktenzeichen: '068/297/43699',
  bescheid_date: '23.04.2025',
};

describe('the generated JSON schema', () => {
  it('describes exactly the three fields the zod contract declares', () => {
    const properties = FIELDS_JSON_SCHEMA.properties as Record<string, unknown>;
    expect(Object.keys(properties).sort()).toEqual([...FIELD_NAMES].sort());
    expect(FIELDS_JSON_SCHEMA.type).toBe('object');
  });

  it('carries the field descriptions through to the model', () => {
    const properties = FIELDS_JSON_SCHEMA.properties as Record<string, { description?: string }>;
    for (const name of FIELD_NAMES) {
      expect(properties[name]!.description).toBeTruthy();
    }
    expect(properties.aktenzeichen!.description).toContain('buchstabengetreu');
  });

  it('stays in step with the zod object it was generated from', () => {
    expect(Object.keys(RAW_FIELDS.shape).sort()).toEqual(
      Object.keys(FIELDS_JSON_SCHEMA.properties as object).sort(),
    );
  });
});

describe('FieldsSchema validation', () => {
  it('accepts a well-formed answer', () => {
    expect(FieldsSchema.safeParse(VALID).success).toBe(true);
  });

  it('rejects an answer that is missing a field', () => {
    const missing = { aktenzeichen: VALID.aktenzeichen, bescheid_date: VALID.bescheid_date };
    const parsed = FieldsSchema.safeParse(missing);
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.some((i) => i.path.includes('issuing_authority'))).toBe(true);
    }
  });

  it('accepts an empty value as "not on this page" rather than calling it malformed', () => {
    // The prompt explicitly asks for an empty string when a value is absent, so
    // rejecting one here would make the prompt and the schema contradict each
    // other. An unread field is caught by the confidence signals and the gate,
    // which is where a reportable outcome belongs.
    expect(FieldsSchema.safeParse({ ...VALID, issuing_authority: '' }).success).toBe(true);
    expect(FieldsSchema.safeParse({ ...VALID, bescheid_date: '' }).success).toBe(true);
  });

  it('rejects a bescheid_date that is present but is not a date', () => {
    const parsed = FieldsSchema.safeParse({ ...VALID, bescheid_date: 'irgendwann' });
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues[0]!.message).toContain('irgendwann');
      expect(parsed.error.issues[0]!.message).toContain('rejected rather than');
    }
  });

  it('rejects a date-shaped string that is not a real day', () => {
    expect(FieldsSchema.safeParse({ ...VALID, bescheid_date: '30.02.2025' }).success).toBe(false);
  });
});

describe('bescheid_date normalisation', () => {
  it('accepts the German form the page prints', () => {
    expect(normaliseBescheidDate('23.04.2025')).toBe('2025-04-23');
    expect(normaliseBescheidDate('3.4.2025')).toBe('2025-04-03');
  });

  it('passes an already-ISO value through', () => {
    expect(normaliseBescheidDate('2025-04-23')).toBe('2025-04-23');
  });

  it('returns null rather than coercing anything else', () => {
    for (const value of ['irgendwann', '', '2025', '04/23/2025', '2025-13-01', '30.02.2025']) {
      expect(normaliseBescheidDate(value)).toBeNull();
    }
  });
});
