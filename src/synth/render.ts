import { PDFDocument, StandardFonts, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import { toGerman } from '../rules/dates.ts';
import type { PlannedDocument } from './content.ts';

/**
 * Renders a planned document to a born-digital A4 PDF with a real text layer.
 *
 * Byte-reproducibility (F2 acceptance criterion 1) rules out anything
 * time-dependent, so document metadata is pinned to a fixed epoch and pdf-lib is
 * asked not to use object streams — the same input then serialises to the same
 * bytes on every run and on every machine.
 */

const PAGE = { width: 595.28, height: 841.89 };
const MARGIN = 56;
const BODY_SIZE = 10.5;
const LINE = 14;

/** A fixed epoch, so two runs at the same seed hash identically. */
const CORPUS_EPOCH = new Date(Date.UTC(2026, 0, 1));

export interface RenderedDocument {
  bytes: Uint8Array;
  /** The text the PDF's text layer carries, in reading order. */
  text: string;
}

interface Cursor {
  page: PDFPage;
  y: number;
}

function draw(cursor: Cursor, text: string, font: PDFFont, size = BODY_SIZE): void {
  cursor.page.drawText(text, {
    x: MARGIN,
    y: cursor.y,
    size,
    font,
    color: rgb(0.05, 0.05, 0.05),
  });
  cursor.y -= LINE;
}

function drawRight(cursor: Cursor, text: string, font: PDFFont, size = BODY_SIZE): void {
  const width = font.widthOfTextAtSize(text, size);
  cursor.page.drawText(text, {
    x: PAGE.width - MARGIN - width,
    y: cursor.y,
    size,
    font,
    color: rgb(0.05, 0.05, 0.05),
  });
}

/** Deterministic greedy wrap at a fixed column count. */
export function wrap(text: string, columns = 88): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/)) {
    if (line === '') line = word;
    else if (line.length + 1 + word.length <= columns) line += ` ${word}`;
    else {
      out.push(line);
      line = word;
    }
  }
  if (line !== '') out.push(line);
  return out;
}

export function bodyLines(doc: PlannedDocument): string[] {
  if (doc.doctype === 'grundsteuer_messbetrag') {
    return [
      'Sehr geehrte Damen und Herren,',
      '',
      ...wrap(
        'für die im Betreff bezeichnete wirtschaftliche Einheit wird der Grundsteuermessbetrag ' +
          'nach den Vorschriften des Grundsteuergesetzes auf der Grundlage des festgestellten ' +
          'Grundsteuerwertes wie folgt festgesetzt.',
      ),
      '',
      `Grundsteuermessbetrag: ${doc.amount} EUR`,
      'Hebeberechtigte Gemeinde: siehe Anlage zum Bescheid',
      'Wirtschaftliche Einheit: bebautes Grundstück, Einfamilienhaus',
      '',
      ...wrap(
        'Dieser Bescheid ergeht nach § 184 der Abgabenordnung. Er ist Grundlagenbescheid für ' +
          'den Grundsteuerbescheid der hebeberechtigten Gemeinde und für diesen bindend.',
      ),
    ];
  }
  return [
    'Sehr geehrte Damen und Herren,',
    '',
    ...wrap(
      'für das im Betreff bezeichnete Grundstück werden die Abfallentsorgungsgebühren für das ' +
        'laufende Erhebungsjahr auf der Grundlage der Abfallgebührensatzung wie folgt ' +
        'festgesetzt.',
    ),
    '',
    'Restabfallbehälter 120 l, Leerung 14-täglich',
    'Bioabfallbehälter 80 l, Leerung 14-täglich',
    `Gesamtbetrag der Gebühren: ${doc.amount} EUR`,
    '',
    ...wrap(
      'Die Gebührenpflicht ergibt sich aus der Satzung über die Abfallentsorgung in der ' +
        'jeweils geltenden Fassung. Der Betrag ist auf das im Briefkopf genannte Konto zu ' +
        'überweisen.',
    ),
  ];
}

export function remedyLines(doc: PlannedDocument): string[] {
  if (doc.doctype === 'grundsteuer_messbetrag') {
    return [
      'Rechtsbehelfsbelehrung',
      ...wrap(
        'Gegen diesen Bescheid kann innerhalb eines Monats nach Bekanntgabe Einspruch ' +
          'eingelegt werden. Der Einspruch ist bei dem im Briefkopf bezeichneten Finanzamt ' +
          'schriftlich einzureichen oder zur Niederschrift zu erklären (§ 355 Abs. 1 AO).',
      ),
    ];
  }
  return [
    'Rechtsbehelfsbelehrung',
    ...wrap(
      'Gegen diesen Bescheid kann innerhalb eines Monats nach Bekanntgabe Widerspruch ' +
        'erhoben werden. Der Widerspruch ist bei der im Briefkopf bezeichneten Behörde ' +
        'schriftlich oder zur Niederschrift einzulegen (§ 70 Abs. 1 VwGO).',
    ),
  ];
}

export function titleFor(doc: PlannedDocument): string {
  return doc.doctype === 'grundsteuer_messbetrag'
    ? 'Bescheid über den Grundsteuermessbetrag'
    : 'Gebührenbescheid über Abfallentsorgungsgebühren';
}

export async function renderDocument(doc: PlannedDocument): Promise<RenderedDocument> {
  const pdf = await PDFDocument.create();
  pdf.setTitle(titleFor(doc));
  pdf.setAuthor(doc.authority.name);
  pdf.setSubject('Synthetischer Bescheid — bescheid-bench');
  pdf.setProducer('bescheid-bench synthetic corpus generator');
  pdf.setCreator('bescheid-bench');
  pdf.setCreationDate(CORPUS_EPOCH);
  pdf.setModificationDate(CORPUS_EPOCH);

  const regular = await pdf.embedFont(StandardFonts.Helvetica);
  const bold = await pdf.embedFont(StandardFonts.HelveticaBold);

  const page = pdf.addPage([PAGE.width, PAGE.height]);
  const cursor: Cursor = { page, y: PAGE.height - MARGIN };
  const emitted: string[] = [];

  const line = (text: string, font: PDFFont = regular, size = BODY_SIZE): void => {
    if (text === '') {
      cursor.y -= LINE * 0.6;
      emitted.push('');
      return;
    }
    draw(cursor, text, font, size);
    emitted.push(text);
  };

  // Letterhead. The Bescheiddatum sits here, adjacent to the authority, which is
  // what `golden/CONVENTIONS.md` uses to distinguish it from the payment date.
  line(doc.authorityLabel, bold, 13);
  line(doc.authority.address, regular, 9.5);
  line('');

  drawRight({ ...cursor, y: cursor.y + LINE * 1.6 }, `Bescheiddatum: ${toGerman(doc.bescheidDate)}`, regular);
  emitted.push(`Bescheiddatum: ${toGerman(doc.bescheidDate)}`);
  line(`Aktenzeichen: ${doc.aktenzeichen}`);
  line('');

  line(titleFor(doc), bold, 12.5);
  line('');
  line(`Betreff: ${doc.subject}`);
  line('');

  for (const text of bodyLines(doc)) line(text);

  if (doc.paymentDueDate !== undefined) {
    line('');
    line(`Fällig am: ${toGerman(doc.paymentDueDate)} (Zahlungsziel, nicht das Bescheiddatum)`);
  }

  line('');
  const remedy = remedyLines(doc);
  line(remedy[0]!, bold);
  for (const text of remedy.slice(1)) line(text);

  const bytes = await pdf.save({ useObjectStreams: false });
  return { bytes, text: emitted.join('\n') };
}
