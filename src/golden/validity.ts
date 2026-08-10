import { EVAL_FIELDS, type EvalField } from '../eval/match.ts';
import { CORPORA } from '../meta/config.ts';

/**
 * Ground-truth **validity**, per corpus per field — V1.
 *
 * R3.T3 checked that the OParl fields were *populated* above 60%. Coverage is
 * not validity, and the difference cost this repo two published zeros.
 *
 * `aktenzeichen` scored `0.000/0.000` on the OParl corpus, and read as "the
 * pipeline extracted nothing". What actually happened is that `Paper.reference`
 * is a Drucksachennummer — an identifier for a paper inside a council
 * information system — while the pipeline extracts the `Aktenzeichen:` printed
 * on the page. Both are real, both are correct, and they are not the same
 * quantity. The comparison was invalid; the extraction was not tested.
 *
 * **A wrong number in your own disfavour is still a wrong number.** An evaluator
 * who works out why a zero is not a zero has to re-derive every other figure
 * here from scratch, which is the opposite of what this repo is for.
 *
 * So each corpus declares, per field, one of two things:
 *
 * - `comparable` — the ground truth denotes the same quantity the pipeline
 *   extracts, so precision and recall over it mean what they appear to mean.
 * - `different_concept` — it does not. The field is **excluded from scoring
 *   entirely**: not counted, not printed as a zero, and never silently dropped.
 *   Every surface that omits it names it and gives this reason.
 *
 * A field the corpus has no ground truth for at all is a third situation and is
 * listed separately in `noGroundTruth`, with its own reason. Folding it into
 * `different_concept` would say something false — that a mapping exists and
 * measures the wrong thing — when the truth is that the source is silent.
 *
 * Every entry carries prose. `validity.test.ts` fails on an empty one, because a
 * flag with no justification is an assertion nobody can check.
 */

export const VALIDITIES = ['comparable', 'different_concept'] as const;
export type Validity = (typeof VALIDITIES)[number];

export interface FieldValidity {
  readonly field: EvalField;
  readonly validity: Validity;
  /** What the ground-truth source actually holds for this field. Never empty. */
  readonly groundTruth: string;
  /** Why that is, or is not, the same quantity the pipeline extracts. Never empty. */
  readonly justification: string;
}

/** A field this corpus's source says nothing about at all. */
export interface AbsentField {
  readonly field: EvalField;
  /** Why the source is silent. Never empty. */
  readonly reason: string;
}

export interface CorpusValidity {
  readonly corpus: ValidityCorpus;
  readonly title: string;
  /** Who produced the ground truth. */
  readonly source: string;
  /** Fields this corpus has ground truth for, each flagged and justified. */
  readonly fields: readonly FieldValidity[];
  /** Fields it does not, each with a reason. */
  readonly noGroundTruth: readonly AbsentField[];
}

/**
 * The corpora a validity report covers.
 *
 * Wider than `CorpusName` on purpose: XFUND-DE has no labels file and no split,
 * so it is not a corpus `corpusPaths()` can address — and it is still a body of
 * third-party ground truth this repo reports numbers from, so the validity
 * question applies to it exactly as much. V1.T3 requires all three.
 */
export const VALIDITY_CORPORA = ['xfund-de', 'oparl', 'synthetic'] as const;
export type ValidityCorpus = (typeof VALIDITY_CORPORA)[number];

/**
 * Every labelled corpus is a validity corpus — the compiler enforces it, so
 * adding a fourth corpus to `CORPORA` without declaring its validity fails
 * `pnpm typecheck` rather than quietly scoring it on every field.
 */
void (CORPORA satisfies readonly ValidityCorpus[]);

/**
 * The three declarations, real corpora first — the same order `pnpm eval --all`
 * prints in, so a reader comparing the two files is never re-sorting in their
 * head.
 */
export const GROUND_TRUTH_VALIDITY: readonly CorpusValidity[] = [
  {
    corpus: 'xfund-de',
    title: 'XFUND-DE — real scanned German documents',
    source: 'third-party annotators, published with the dataset',
    fields: [],
    noGroundTruth: EVAL_FIELDS.map((field) => ({
      field,
      reason:
        'XFUND is a form-understanding benchmark whose annotations are the transcribed text of ' +
        'each page. It carries no Bescheiddatum, no Aktenzeichen, no issuing authority and no ' +
        'Rechtsbehelfsbelehrung, so it can score an OCR engine and nothing else. The one ' +
        'quantity it does measure — character accuracy of a transcription against the same ' +
        "page's annotation — is the same concept on both sides, which is why the A/B between " +
        'the two engines is reported and these four rows are not.',
    })),
  },
  {
    corpus: 'oparl',
    title: 'OParl — real German municipal documents',
    source: "each municipality's own published OParl database, read mechanically",
    fields: [
      {
        field: 'issuing_authority',
        validity: 'comparable',
        groundTruth: "the OParl `Body`'s `name` — the publishing authority's own name for itself",
        justification:
          'The body name and the letterhead name the same institution, so a match means the ' +
          'pipeline read the sender correctly; this is the one OParl field that measures what it ' +
          'appears to measure.',
      },
      {
        field: 'aktenzeichen',
        validity: 'different_concept',
        groundTruth: 'OParl `Paper.reference` — a Drucksachennummer',
        justification:
          'A Drucksachennummer identifies a paper inside a council information system, while the ' +
          'pipeline extracts the reference printed on the document, and a council paper ' +
          'routinely carries both — so agreement between them would be a coincidence and ' +
          'disagreement is not an extraction error.',
      },
      {
        field: 'bescheid_date',
        validity: 'different_concept',
        groundTruth: "OParl `Paper.date` — the paper's own date in the council database",
        justification:
          "The database date is the paper's date of record in the council system, while the " +
          'pipeline extracts the Bescheiddatum printed beside the letterhead, and nothing ' +
          'requires the two to be the same day.',
      },
    ],
    noGroundTruth: [
      {
        field: 'deadline_end',
        reason:
          'The OParl schema has no statutory-response-period field, so the corpus states nothing ' +
          'about a deadline. Every row carries `expected_deadline: null` because this repo\'s ' +
          'own label contract requires it of an out-of-domain DocType — which makes that null ' +
          "this repo's rule about Vorlagen rather than a municipality's statement, and scoring " +
          'the pipeline against it would be scoring the pipeline against itself.',
      },
    ],
  },
  {
    corpus: 'synthetic',
    title: 'Synthetic — generated by this repo',
    source: "this repo's generator, which wrote the document and the label together",
    fields: [
      {
        field: 'issuing_authority',
        validity: 'comparable',
        groundTruth: 'the exact string the generator printed on the letterhead',
        justification:
          'The label is the value on the page by construction, so the comparison is the ' +
          'intended one — with the standing caveat that it measures the harness rather than ' +
          'performance on documents nobody here wrote.',
      },
      {
        field: 'aktenzeichen',
        validity: 'comparable',
        groundTruth: 'the exact string the generator printed as the Aktenzeichen',
        justification:
          'Same quantity on both sides, verbatim, and compared verbatim — the exact-match rule ' +
          'in `golden/CONVENTIONS.md` exists so an O-for-0 substitution cannot be normalised away.',
      },
      {
        field: 'bescheid_date',
        validity: 'comparable',
        groundTruth: 'the date the generator printed beside the letterhead',
        justification:
          'The generator also prints a `Fällig am` payment date on some documents and never ' +
          'labels it, so this row genuinely tests that the right one of the two is read.',
      },
      {
        field: 'deadline_end',
        validity: 'comparable',
        groundTruth: "the deadline the generator's own statutory implementation computed",
        justification:
          'Same concept as the derived deadline, and the only deadline ground truth in the repo ' +
          '— but the truth comes from a twin implementation of the statute written for this ' +
          "project, so it tests agreement between two readings of §§ 122/355 AO and the Länder " +
          'holiday tables, not agreement with the statute itself; the statute is verified ' +
          'separately in `src/rules/*.test.ts`.',
      },
    ],
    noGroundTruth: [],
  },
];

export function validityFor(corpus: ValidityCorpus): CorpusValidity {
  const found = GROUND_TRUTH_VALIDITY.find((entry) => entry.corpus === corpus);
  if (found === undefined) {
    // Unreachable through the type, and a named throw beats an undefined that
    // would silently score an unflagged corpus on every field.
    throw new Error(`no ground-truth validity declared for corpus "${corpus}"`);
  }
  return found;
}

/** The fields this corpus may be scored on — everything else is excluded by name. */
export function comparableFields(validity: CorpusValidity): EvalField[] {
  return validity.fields
    .filter((entry) => entry.validity === 'comparable')
    .map((entry) => entry.field);
}

/** The fields excluded because the ground truth measures something else. */
export function excludedFields(validity: CorpusValidity): FieldValidity[] {
  return validity.fields.filter((entry) => entry.validity === 'different_concept');
}

/**
 * The excluded-fields line, and the no-ground-truth line — V1.T2.
 *
 * Rendered wherever a metrics table is printed. An excluded field that appears
 * nowhere is indistinguishable from a field nobody thought about, which is the
 * state this whole module exists to end.
 *
 * No line begins with `|`: F8.S2.T3 pins the sweep's table-row count, and a note
 * that looked like a table row would break it.
 */
export function renderValidityNotes(
  excluded: readonly FieldValidity[],
  noGroundTruth: readonly AbsentField[],
): string[] {
  const lines: string[] = [];

  if (excluded.length > 0) {
    lines.push(
      `excluded from scoring (${excluded.length}): ground truth measures a different concept —`,
    );
    for (const entry of excluded) {
      lines.push(`- ${entry.field}: ${entry.groundTruth}. ${entry.justification}`);
    }
  }

  // Grouped by reason: XFUND-DE is silent about all four fields for one reason,
  // and four copies of that sentence is noise a reader learns to skip.
  const byReason = new Map<string, EvalField[]>();
  for (const absent of noGroundTruth) {
    const existing = byReason.get(absent.reason);
    if (existing === undefined) byReason.set(absent.reason, [absent.field]);
    else existing.push(absent.field);
  }
  for (const [reason, fields] of byReason) {
    lines.push(`no ground truth for ${fields.join(', ')}: ${reason}`);
  }

  return lines;
}

/** One line per corpus per field — what `pnpm validate:golden` prints. */
export function renderValidityReport(
  corpora: readonly CorpusValidity[] = GROUND_TRUTH_VALIDITY,
): string[] {
  const lines: string[] = ['ground-truth validity — per corpus, per field:'];
  for (const validity of corpora) {
    lines.push('', `${validity.corpus} — ${validity.title}`, `  source: ${validity.source}`);
    for (const entry of validity.fields) {
      lines.push(`  ${entry.field}: ${entry.validity} — ${entry.groundTruth}. ${entry.justification}`);
    }
    for (const absent of validity.noGroundTruth) {
      lines.push(`  ${absent.field}: no_ground_truth — ${absent.reason}`);
    }
  }
  return lines;
}
