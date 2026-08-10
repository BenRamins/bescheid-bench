import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  availableXfundPages,
  benchmarkDir,
  benchmarkIsCached,
  readXfundPages,
} from '../corpus/benchmark.ts';
import { resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import {
  benchmarkBanner,
  benchmarkTable,
  OCR_BENCHMARK_METRIC,
  ocrBenchmarkPath,
  readOcrBenchmark,
  regionsOf,
  scorePage,
  writeOcrBenchmark,
  type OcrBenchmarkRecord,
} from './ocr-benchmark.ts';

/**
 * R2 — the real-scan arm.
 *
 * The metric is tested on strings, so it is pinned on every machine whether or
 * not the 274 MB archive is present. The tests that genuinely need the archive
 * **skip with a named reason** rather than failing — R2.T4. A suite that goes
 * red because someone has not downloaded a third-party benchmark is a suite that
 * gets its assertions weakened, and this repo cannot afford that.
 */

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratchConfig(): ResolvedConfig {
  const dir = mkdtempSync(join(tmpdir(), 'bench-'));
  temps.push(dir);
  return { ...resolveConfig(), dataDir: dir };
}

const config = resolveConfig();
const archivePresent = benchmarkIsCached('xfund-de', config);
const skipReason = `the XFUND-DE archive is not in ${benchmarkDir('xfund-de', config)} — run \`pnpm fetch:benchmark --set=xfund-de\``;

describe('scorePage — the metric, on strings', () => {
  it('scores a perfect transcription 1', () => {
    expect(scorePage(['Finanzamt München', 'Bescheiddatum'], 'Finanzamt München\nBescheiddatum')).toBe(
      1,
    );
  });

  it('scores an empty transcription 0', () => {
    expect(scorePage(['Finanzamt München'], '')).toBe(0);
  });

  it('does not penalise text the annotators never covered', () => {
    // The engine read the whole page; XFUND annotated two fragments of it. An
    // engine that reads *more* correctly must not score worse for it.
    const recovered =
      'Landeshauptstadt München\nFormular A-12\nFinanzamt München\nBescheiddatum: 22.04.2025\nSeite 1 von 3';
    expect(scorePage(['Finanzamt München', 'Bescheiddatum: 22.04.2025'], recovered)).toBe(1);
  });

  it('does penalise annotated text the engine got wrong', () => {
    const perfect = scorePage(['Grundsteuermessbetrag'], 'Grundsteuermessbetrag');
    const mangled = scorePage(['Grundsteuermessbetrag'], 'Grundsteuermesspetraq');
    expect(mangled).toBeLessThan(perfect);
    expect(mangled).toBeGreaterThan(0);
  });

  it('weights by region length, so checkbox captions cannot outvote a paragraph', () => {
    const long = 'Gegen diesen Bescheid kann innerhalb eines Monats nach Bekanntgabe Einspruch eingelegt werden';
    const short = 'Ja';

    // The long region read correctly, the short one missed.
    const longRight = scorePage([long, short], long);
    // The short region read correctly, the long one missed.
    const shortRight = scorePage([long, short], short);

    expect(longRight).toBeGreaterThan(shortRight);
    expect(longRight).toBeGreaterThan(0.9);
  });

  it('ignores blank regions rather than scoring them as misses', () => {
    expect(scorePage(['Finanzamt', '', '  '], 'Finanzamt')).toBe(1);
  });

  it('treats a page with no annotations at all as a non-question', () => {
    expect(scorePage([], '')).toBe(1);
    expect(scorePage([], 'the engine read something')).toBe(0);
  });
});

describe('the benchmark record', () => {
  it('round-trips through disk with its provenance intact', () => {
    const scratch = scratchConfig();
    const written = writeOcrBenchmark(
      [{ engine: 'local', n: 199, accuracy: 0.5, failed: 0, seconds_per_page: 1.2 }],
      scratch,
      '2026-08-03T00:00:00.000Z',
    );
    expect(existsSync(ocrBenchmarkPath(scratch))).toBe(true);

    const read = readOcrBenchmark(scratch);
    expect(read).toEqual(written);
    // The one thing this record exists to say.
    expect(read?.provenance).toBe('third-party-annotations');
    expect(read?.corpus).toBe('xfund-de');
  });

  it('names the corpus and the third party on the banner’s first line', () => {
    const record: OcrBenchmarkRecord = {
      corpus: 'xfund-de',
      provenance: 'third-party-annotations',
      source: 'https://github.com/doc-analysis/XFUND',
      release: 'v1.0',
      metric: OCR_BENCHMARK_METRIC,
      scored_at: '2026-08-03T00:00:00.000Z',
      engines: [{ engine: 'local', n: 199, accuracy: 0.512, failed: 0, seconds_per_page: 1.2 }],
    };
    const banner = benchmarkBanner(record);
    expect(banner).toContain('XFUND-DE');
    expect(banner).toContain('real scanned German documents');
    expect(banner).toContain('n=199');
  });

  it('renders one row per engine over an identical n — R9b.T1', () => {
    const record: OcrBenchmarkRecord = {
      corpus: 'xfund-de',
      provenance: 'third-party-annotations',
      source: 'https://github.com/doc-analysis/XFUND',
      release: 'v1.0',
      metric: OCR_BENCHMARK_METRIC,
      scored_at: '2026-08-03T00:00:00.000Z',
      engines: [
        { engine: 'local', n: 199, accuracy: 0.512, failed: 0, seconds_per_page: 1.2 },
        { engine: 'vlm', n: 199, accuracy: 0.604, failed: 0, seconds_per_page: 4.4 },
      ],
    };
    const table = benchmarkTable(record);
    const rows = table.filter((line) => line.startsWith('| local') || line.startsWith('| vlm'));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('199');
    expect(rows[1]).toContain('199');
    // The metric is stated, not assumed.
    expect(table.join('\n')).toContain(OCR_BENCHMARK_METRIC);
  });

  it('returns null rather than throwing when nothing has been scored yet', () => {
    expect(readOcrBenchmark(scratchConfig())).toBeNull();
  });
});

describe('the archive', () => {
  it.skipIf(!archivePresent)('parses the published annotations into pages', () => {
    const pages = readXfundPages(config);
    expect(pages.length).toBeGreaterThan(0);
    // Every page names an image and carries annotator text.
    for (const page of pages.slice(0, 20)) {
      expect(page.image).toMatch(/\.(jpe?g|png)$/i);
      expect(page.regions).toBeGreaterThan(0);
      expect(regionsOf(page).length).toBeGreaterThan(0);
    }
  });

  it.skipIf(!archivePresent)('only offers pages whose image is actually on disk', () => {
    const available = availableXfundPages(config);
    expect(available.length).toBeLessThanOrEqual(readXfundPages(config).length);
  });

  it.skipIf(archivePresent)(`skips with a named reason when the archive is absent: ${skipReason}`, () => {
    // Reached only on a machine that has not fetched it. The point is that the
    // reason names the missing archive and the command that gets it — R2.T4.
    expect(readXfundPages(config)).toEqual([]);
    expect(availableXfundPages(config)).toEqual([]);
  });
});
