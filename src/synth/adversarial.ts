import { PDFDocument, StandardFonts } from 'pdf-lib';
import { buildEncryptedPdf } from './encrypt-pdf.ts';

/**
 * Spec F2 rule 7 — three files that are not usable notices.
 *
 * They exist to prove the pipeline degrades without crashing: each carries a
 * `doctype: unknown` label, and each must produce a *distinct* `OcrFailure`
 * reason rather than one generic shrug (F3 acceptance criterion 3).
 */

export const ADVERSARIAL_PAGE_COUNT = 300;

export interface AdversarialFile {
  docId: string;
  bytes: Uint8Array;
  /** Why this file is unusable, for the corpus documentation. */
  reason: string;
}

async function buildLongPdf(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle('Sammelakte');
  pdf.setProducer('bescheid-bench synthetic corpus generator');
  pdf.setCreator('bescheid-bench');
  pdf.setCreationDate(new Date(Date.UTC(2026, 0, 1)));
  pdf.setModificationDate(new Date(Date.UTC(2026, 0, 1)));

  const font = await pdf.embedFont(StandardFonts.Helvetica);
  for (let n = 1; n <= ADVERSARIAL_PAGE_COUNT; n++) {
    const page = pdf.addPage([595.28, 841.89]);
    page.drawText(`Blatt ${n} von ${ADVERSARIAL_PAGE_COUNT} - Sammelakte ohne Bescheid`, {
      x: 56,
      y: 780,
      size: 11,
      font,
    });
  }
  return pdf.save({ useObjectStreams: false });
}

export async function buildAdversarialFiles(seed: number): Promise<AdversarialFile[]> {
  return [
    {
      docId: `adversarial-${seed}-empty`,
      bytes: new Uint8Array(0),
      reason: 'zero-byte file: there is nothing to open',
    },
    {
      docId: `adversarial-${seed}-encrypted`,
      bytes: buildEncryptedPdf(),
      reason: 'password-protected: the content cannot be read without a password',
    },
    {
      docId: `adversarial-${seed}-longform`,
      bytes: await buildLongPdf(),
      reason: `${ADVERSARIAL_PAGE_COUNT}-page bundle: not a single Verwaltungsakt`,
    },
  ];
}
