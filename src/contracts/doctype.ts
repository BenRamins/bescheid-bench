/**
 * The DocTypes. Run-1 decision 3 named two plus the refusal value; R3 adds a
 * third that exists precisely because it is **out of domain**.
 *
 * - `grundsteuer_messbetrag`, `kommunal_gebuehren` — Verwaltungsakte. Each
 *   carries a Rechtsbehelfsbelehrung, an addressee and a statutory response
 *   period, which is what makes a derived deadline meaningful.
 * - `kommunale_vorlage` — a real municipal council paper (`Vorlage`,
 *   `Beschlussvorlage`), published by German municipalities through OParl. It is
 *   a genuine administrative document and it is **not** a Verwaltungsakt: no
 *   remedy instruction, no addressee, no response period. There is no deadline
 *   to derive and the correct answer is `unresolved`.
 * - `unknown` — the refusal value, for a document the classifier could not
 *   place at all.
 *
 * The distinction between the last two matters. `unknown` means "this pipeline
 * could not tell what this is"; `kommunale_vorlage` means "this pipeline knows
 * exactly what this is, and it is not the kind of thing it answers questions
 * about". Collapsing them would turn a confident, correct refusal into an
 * apparent classification failure — and R3's whole point is that meeting real
 * documents outside its domain and declining to answer is the gate working.
 */
export const DOCTYPES = [
  'grundsteuer_messbetrag',
  'kommunal_gebuehren',
  'kommunale_vorlage',
  'unknown',
] as const;

export type DocType = (typeof DOCTYPES)[number];

/** The DocTypes a document can actually be, as opposed to `unknown`. */
export type KnownDocType = Exclude<DocType, 'unknown'>;

/**
 * DocTypes this pipeline recognises but does not answer for — R3.T4.
 *
 * A document here is classified successfully and then held, with
 * `doctype_out_of_domain` in its reason. It is not a failure and must never be
 * counted as one.
 */
export const OUT_OF_DOMAIN_DOCTYPES = ['kommunale_vorlage'] as const;
export type OutOfDomainDocType = (typeof OUT_OF_DOMAIN_DOCTYPES)[number];

/**
 * The DocTypes that *are* Verwaltungsakte, and therefore the only ones with a
 * statutory branch, a remedy and a registry of issuing authorities.
 *
 * Everything keyed on this was keyed on `KnownDocType` before R3. The rename is
 * the point: `KnownDocType` now includes a DocType with no branch, and a table
 * that must have an entry per branch should say *branch*, not *known*.
 */
export type VerwaltungsaktDocType = Exclude<DocType, 'unknown' | OutOfDomainDocType>;

export const VERWALTUNGSAKT_DOCTYPES = [
  'grundsteuer_messbetrag',
  'kommunal_gebuehren',
] as const satisfies readonly VerwaltungsaktDocType[];

/** True for a DocType this pipeline recognises but declines to answer for. */
export function isOutOfDomain(doctype: DocType): doctype is OutOfDomainDocType {
  return (OUT_OF_DOMAIN_DOCTYPES as readonly string[]).includes(doctype);
}

/**
 * The reason string a held out-of-domain document carries — R3.T4.
 *
 * A constant rather than a literal at each site, because the test asserts on it
 * and two copies would eventually disagree.
 */
export const OUT_OF_DOMAIN_REASON = 'doctype_out_of_domain';
