import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { installStreamGuards, outLine } from '../src/meta/cli.ts';
import { readLabels } from '../src/golden/labels.ts';
import { readAllResults } from '../src/extract/results.ts';
import { cachePathFor } from '../src/ocr/analyze.ts';
import { dataPaths, resolveConfig } from '../src/meta/config.ts';
import { OcrResultSchema } from '../src/ocr/types.ts';

installStreamGuards();

/**
 * `pnpm authority:failures` — R5.T1.
 *
 * Every dev-split document whose extracted `issuing_authority` does not match
 * the label, classified by cause, into `data/results/authority-failures.md`.
 *
 * The classification is mechanical and deliberately blunt. The one question that
 * decides everything is **whether the page carries the value at all**: if the
 * OCR text does not contain the label's authority, no prompt and no registry
 * entry could have recovered it, and the failure belongs to the scan. Getting
 * that distinction right is the whole point of the exercise, because the four
 * causes have four completely different remedies and only one of them is worth
 * spending a run on.
 */

const config = resolveConfig();
const byId = new Map(readAllResults(config).map((result) => [result.doc_id, result]));

const normalise = (value: string): string => value.toLowerCase().replace(/\s+/g, ' ').trim();

function pageText(docId: string): string {
  const path = cachePathFor(config, docId, 'local');
  if (!existsSync(path)) return '';
  const parsed = OcrResultSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  if (!parsed.success) return '';
  return parsed.data.pages.map((page) => page.text).join(' ');
}

export type FailureCause =
  | 'ocr_damage_absent'
  | 'ocr_damage_confabulated'
  | 'normalisation_mismatch'
  | 'prompt_miss_empty'
  | 'prompt_miss_wrong_value';

const MEANINGS: Record<FailureCause, string> = {
  ocr_damage_absent:
    'the value is not recoverable from the page at all — the stamp destroyed it, and the model correctly returned nothing',
  ocr_damage_confabulated:
    'the model returned a fragment or a neighbouring string; the page does not carry the clean value',
  normalisation_mismatch:
    'both strings name the same authority and differ only by a suffix or by spacing',
  prompt_miss_empty: 'the value is legible on the page and the model returned nothing',
  prompt_miss_wrong_value: 'the value is legible on the page and the model chose a different string',
};

export function classifyFailure(want: string, got: string, page: string): FailureCause {
  const onPage = normalise(page).includes(normalise(want));
  if (got === '') return onPage ? 'prompt_miss_empty' : 'ocr_damage_absent';
  if (!onPage) return 'ocr_damage_confabulated';
  if (normalise(got).includes(normalise(want)) || normalise(want).includes(normalise(got))) {
    return 'normalisation_mismatch';
  }
  return 'prompt_miss_wrong_value';
}

interface Row {
  doc: string;
  tier: string;
  want: string;
  got: string;
  cause: FailureCause;
}

const rows: Row[] = [];
for (const label of readLabels()) {
  if (label.split !== 'dev' || label.fields === null) continue;
  const result = byId.get(label.doc_id);
  if (result === undefined) continue;

  const want = label.fields.issuing_authority;
  const got = result.fields?.issuing_authority.value ?? '';
  if (normalise(got) === normalise(want)) continue;

  rows.push({
    doc: label.doc_id,
    tier: result.tier,
    want,
    got,
    cause: classifyFailure(want, got, pageText(label.doc_id)),
  });
}

const counts = new Map<FailureCause, number>();
const tiers = new Map<string, number>();
for (const row of rows) {
  counts.set(row.cause, (counts.get(row.cause) ?? 0) + 1);
  tiers.set(row.tier, (tiers.get(row.tier) ?? 0) + 1);
}

const lines = [
  '# issuing_authority failure taxonomy — R5.T1',
  '',
  'Every dev-split document whose extracted `issuing_authority` does not match the',
  'label, classified by cause. Regenerate with `pnpm authority:failures`.',
  '',
  `**${rows.length} failures over the dev split.** The counts below sum to the number`,
  'the eval reports as missed.',
  '',
  '## By cause',
  '',
  '| cause | count | what it means |',
  '|---|---|---|',
  ...[...counts.entries()].map(([cause, n]) => `| \`${cause}\` | ${n} | ${MEANINGS[cause]} |`),
  '',
  '## By tier',
  '',
  '| tier | failures |',
  '|---|---|',
  ...[...tiers.entries()].map(([tier, n]) => `| ${tier} | ${n} |`),
  '',
  '## Every failure',
  '',
  '| doc_id | tier | label | extracted | cause |',
  '|---|---|---|---|---|',
  ...rows.map(
    (row) =>
      `| \`${row.doc}\` | ${row.tier} | ${row.want} | \`${row.got === '' ? '(empty)' : row.got}\` | \`${row.cause}\` |`,
  ),
  '',
];

mkdirSync(dataPaths(config).results, { recursive: true });
const target = join(dataPaths(config).results, 'authority-failures.md');
writeFileSync(target, lines.join('\n'), 'utf8');

outLine(`${rows.length} failures written to ${target}`);
for (const [cause, n] of counts) outLine(`  ${cause.padEnd(26)} ${n}`);
for (const [tier, n] of tiers) outLine(`  tier ${tier.padEnd(21)} ${n}`);
