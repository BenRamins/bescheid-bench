import { z } from 'zod';
import { DocIdSchema } from './doc-id.ts';
import { DOCTYPES, isOutOfDomain } from './doctype.ts';

/**
 * `GoldenLabel`, per F1 spec rule 4 — the ground-truth record for one document.
 *
 * `provenance` is the load-bearing field: `synthetic` means the generator wrote
 * both the document and this row and therefore knows the truth by construction;
 * `human` means a person read a real document. Run-1 decision 11 forbids the
 * agent from ever writing a `human` row.
 */

const nonEmpty = z.string().trim().min(1);

export const SPLITS = ['dev', 'test'] as const;

export const LabelFieldsSchema = z.object({
  issuing_authority: nonEmpty,
  aktenzeichen: nonEmpty,
  bescheid_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'bescheid_date must be ISO YYYY-MM-DD'),
});

export const GoldenLabelSchema = z
  .object({
    doc_id: DocIdSchema,
    sha256: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 must be 64 lowercase hex characters'),
    source_url: nonEmpty,
    doctype: z.enum(DOCTYPES),
    split: z.enum(SPLITS),
    /**
     * Null only where there is nothing to label: the adversarial files carry
     * `doctype: unknown` and have no Aktenzeichen to record.
     */
    fields: LabelFieldsSchema.nullable(),
    expected_deadline: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullable(),
    label_version: nonEmpty,
    labelled_at: nonEmpty,
    /**
     * Where this row's ground truth came from — R3.T2 adds the third value.
     *
     * - `synthetic` — the generator wrote both the document and this row, so it
     *   knows the truth by construction.
     * - `human` — a person read a real document. Run-1 decision 11 forbids the
     *   agent from ever writing one.
     * - `oparl-metadata` — read mechanically out of a municipality's *own*
     *   published database, alongside the PDF carrying the same values. It is
     *   neither of the other two and must not be recorded as either: nobody here
     *   read the document, and nobody here generated it. `Paper.reference` →
     *   `aktenzeichen`, `Paper.date` → `bescheid_date`, the `Body`'s `name` →
     *   `issuing_authority`, verbatim in every case. There is no judgement in
     *   the mapping, which is exactly what makes it not labelling.
     */
    provenance: z.enum(['synthetic', 'human', 'oparl-metadata']),
    /**
     * The labeller has not yet computed the statutory deadline for this
     * document — distinct from `expected_deadline: null` on a `doctype:
     * unknown` row, where there is nothing to label at all. Literal `true`
     * rather than boolean: one way to say it, and absence means labelled.
     */
    deadline_unlabelled: z.literal(true).optional(),
  })
  .superRefine((label, ctx) => {
    const marked = label.deadline_unlabelled === true;

    if (marked && label.expected_deadline !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['deadline_unlabelled'],
        message:
          'deadline_unlabelled: true contradicts a non-null expected_deadline — a label cannot ' +
          'both say the deadline is not yet labelled and carry one',
      });
    }

    if (marked && label.doctype === 'unknown') {
      ctx.addIssue({
        code: 'custom',
        path: ['deadline_unlabelled'],
        message:
          'doctype "unknown" has no deadline to label at all; deadline_unlabelled is for a ' +
          'document that needs one but has not had it computed yet',
      });
    }

    if (marked && label.provenance === 'synthetic') {
      ctx.addIssue({
        code: 'custom',
        path: ['deadline_unlabelled'],
        message:
          'deadline_unlabelled is not allowed on a synthetic label — the generator always knows ' +
          'expected_deadline',
      });
    }

    // Marker checks above must see every doctype, including `unknown` — this
    // return may not move earlier or the marker+unknown-doctype rule above
    // never fires.
    if (label.doctype === 'unknown') return;

    // An out-of-domain DocType is classified successfully and has no statutory
    // deadline at all — R3.T4. `expected_deadline: null` is the *correct* label
    // here, not an unlabelled one, so it is exempt from the rule below rather
    // than forced to carry `deadline_unlabelled: true`, which would say
    // something false: there is nothing waiting to be computed.
    if (isOutOfDomain(label.doctype)) {
      if (label.expected_deadline !== null) {
        ctx.addIssue({
          code: 'custom',
          path: ['expected_deadline'],
          message:
            `a ${label.doctype} is not a Verwaltungsakt and has no statutory period; ` +
            'expected_deadline must be null',
        });
      }
      if (label.fields === null) {
        ctx.addIssue({
          code: 'custom',
          path: ['fields'],
          message: `a ${label.doctype} label must still carry the field values it does have`,
        });
      }
      return;
    }

    if (label.fields === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['fields'],
        message: `a ${label.doctype} label must carry field values`,
      });
    }
    if (label.expected_deadline === null && !marked) {
      ctx.addIssue({
        code: 'custom',
        path: ['expected_deadline'],
        message:
          `a ${label.doctype} label must carry an expected_deadline, or set ` +
          'deadline_unlabelled: true if it has not been computed yet',
      });
    }
  });

export type LabelFields = z.infer<typeof LabelFieldsSchema>;
export type GoldenLabel = z.infer<typeof GoldenLabelSchema>;
export type Split = (typeof SPLITS)[number];
