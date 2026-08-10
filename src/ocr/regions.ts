import type { BBox, OcrRegion, RegionKind } from './types.ts';

/**
 * Grouping recognised lines into the three regions a Bescheid has.
 *
 * Both OCR paths — the PDF text layer and tesseract — produce positioned lines
 * with a confidence, so they share this. The classification is deliberately
 * boring: the letterhead is the top band, the Rechtsbehelfsbelehrung is
 * everything from its heading down, and the rest is body. Downstream, F4 refuses
 * to classify a document whose remedy region is missing.
 *
 * **The split is presentational** — R7. Nothing in the deadline path depends on
 * it: the issuing authority reaching the deadline engine is the *extracted
 * field*, prompted over whole-page text, and the Bundesland resolution in
 * `src/rules/land.ts` anchors on the authority's own name rather than on a page
 * position. Classification is the only consumer, and it already falls back to
 * full text when a region is missing. A real letter that puts its letterhead
 * somewhere other than the top 20% therefore costs a nicer region breakdown in
 * `pnpm explain`, not a deadline.
 */

/**
 * Fraction of page height, measured from the top, that counts as letterhead.
 * Presentational: see the module note above.
 */
export const LETTERHEAD_BAND = 0.2;

/**
 * The heading that opens a remedy instruction — R8, and the single declaration
 * of it (`src/classify/classify.ts` re-exports this one).
 *
 * `Rechtsbehelfsbelehrung` is the usual spelling; `Rechtsmittelbelehrung` and
 * `Belehrung über den (zulässigen) Rechtsbehelf` are ordinary alternates that a
 * real corpus carries and run 1 would have read as "no remedy instruction",
 * i.e. `doctype: unknown`.
 *
 * Bare `Rechtsbehelf` is deliberately **rejected**. An informational letter
 * saying "gegen diese Mitteilung ist kein Rechtsbehelf gegeben" would flip F4
 * rule 2's presence test and put a statutory deadline on something that is not a
 * Verwaltungsakt — the exact failure this project exists to prevent, arrived at
 * from the other direction.
 */
export const REMEDY_HEADING =
  /rechtsbehelfsbelehrung|rechtsmittelbelehrung|belehrung\s+über\s+den\s+(?:zulässigen\s+)?rechtsbehelf/i;

export interface PositionedLine {
  text: string;
  /** 0 at the top of the page, 1 at the bottom. */
  topFraction: number;
  bbox: BBox;
  /** 0..1, or `null` where the engine reports none — see `ConfidenceSchema`. */
  confidence: number | null;
}

export function classifyLines(lines: readonly PositionedLine[]): RegionKind[] {
  const remedyStart = lines.findIndex((line) => REMEDY_HEADING.test(line.text));
  return lines.map((line, index) => {
    if (remedyStart !== -1 && index >= remedyStart) return 'remedy';
    return line.topFraction <= LETTERHEAD_BAND ? 'letterhead' : 'body';
  });
}

function mergeBoxes(boxes: readonly BBox[]): BBox {
  if (boxes.length === 0) return { x: 0, y: 0, width: 0, height: 0 };
  // Folded rather than spread. `Math.min(...arr)` pushes every element onto the
  // argument stack, which throws `RangeError: Maximum call stack size exceeded`
  // somewhere above 100k elements on the pinned Node — and `boxes` is one region
  // of a page whose line count a hostile PDF chooses. A crash here would escape
  // the pipeline boundary that `src/ocr/pdfjs.ts` promises never to cross.
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const b of boxes) {
    if (b.x < x0) x0 = b.x;
    if (b.y < y0) y0 = b.y;
    if (b.x + b.width > x1) x1 = b.x + b.width;
    if (b.y + b.height > y1) y1 = b.y + b.height;
  }
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** Collapse classified lines into one region per kind, in document order. */
export function buildRegions(lines: readonly PositionedLine[]): OcrRegion[] {
  const kinds = classifyLines(lines);
  const order: RegionKind[] = [];
  const grouped = new Map<RegionKind, PositionedLine[]>();

  kinds.forEach((kind, index) => {
    if (!grouped.has(kind)) {
      grouped.set(kind, []);
      order.push(kind);
    }
    grouped.get(kind)!.push(lines[index]!);
  });

  return order.map((kind) => {
    const members = grouped.get(kind)!;
    return {
      kind,
      text: members.map((line) => line.text).join('\n'),
      bbox: mergeBoxes(members.map((line) => line.bbox)),
      confidence: mean(members.map((line) => line.confidence)),
    };
  });
}

/**
 * Mean, propagating absence.
 *
 * One unmeasured line makes the region's confidence unmeasured. Treating a
 * `null` as a 0 would invent a bad reading; skipping it would report the mean of
 * the lines that happened to carry a number as though it covered the region.
 */
export function mean(values: readonly (number | null)[]): number | null {
  if (values.length === 0) return 0;
  if (values.some((value) => value === null)) return null;
  return values.reduce((sum: number, value) => sum + (value ?? 0), 0) / values.length;
}

/** Clamp a confidence into `[0,1]` so no adapter can report an impossible one. */
export function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}
