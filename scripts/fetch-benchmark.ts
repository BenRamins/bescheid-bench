import { errLine, flagString, installStreamGuards, outLine, parseArgs } from '../src/meta/cli.ts';
import {
  BENCHMARK_SETS,
  benchmarkDir,
  extractBenchmarkImages,
  fetchBenchmark,
  readXfundPages,
} from '../src/corpus/benchmark.ts';
import { resolveConfig } from '../src/meta/config.ts';

installStreamGuards();

/**
 * `pnpm fetch:benchmark --set=xfund-de` — R2.T1.
 *
 * Downloads a published benchmark into `$DATA_DIR/benchmarks/<set>/`, verifies
 * every asset's SHA-256 and unpacks the page images. Only hashes and URLs are
 * ever committed; the documents are not this repo's to redistribute, and
 * `$DATA_DIR` is git-ignored so they cannot be added by accident.
 *
 * Idempotent: a second run reports `cached` and makes no request.
 */

const args = parseArgs();
const config = resolveConfig();
const set = flagString(args, 'set') ?? 'xfund-de';

if (BENCHMARK_SETS[set] === undefined) {
  errLine(`unknown benchmark set "${set}" — have ${Object.keys(BENCHMARK_SETS).join(', ')}`);
  process.exit(1);
}

const lines = await fetchBenchmark(set, config, (line) => {
  outLine(
    `${line.asset} ${line.outcome} ${(line.bytes / 1_048_576).toFixed(1)} MB sha256=${line.sha256}`,
  );
});

const extracted = extractBenchmarkImages(config);
const pages = readXfundPages(config);

outLine(
  `${lines.filter((l) => l.outcome === 'cached').length} cached, ` +
    `${lines.filter((l) => l.outcome === 'fetched').length} fetched`,
);
outLine(`${extracted} image(s) unpacked, ${pages.length} annotated page(s) available`);
outLine(`benchmark dir: ${benchmarkDir(set, config)}`);
