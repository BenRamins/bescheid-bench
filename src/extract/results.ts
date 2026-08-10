import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PipelineResultSchema, type PipelineResult } from '../contracts/result.ts';
import { dataPaths, resolveConfig, type ResolvedConfig } from '../meta/config.ts';

/** Reading and writing `$DATA_DIR/results/<doc_id>.json`. */

export function resultPath(config: ResolvedConfig, docId: string): string {
  return join(dataPaths(config).results, `${docId}.json`);
}

export function writeResult(result: PipelineResult, config: ResolvedConfig = resolveConfig()): void {
  mkdirSync(dataPaths(config).results, { recursive: true });
  writeFileSync(resultPath(config, result.doc_id), JSON.stringify(result, null, 2) + '\n', 'utf8');
}

export function readResult(
  docId: string,
  config: ResolvedConfig = resolveConfig(),
): PipelineResult | null {
  const path = resultPath(config, docId);
  if (!existsSync(path)) return null;
  const parsed = PipelineResultSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  return parsed.success ? parsed.data : null;
}

/** Every result on disk, sorted by doc_id so output is stable. */
export function readAllResults(config: ResolvedConfig = resolveConfig()): PipelineResult[] {
  const dir = dataPaths(config).results;
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter(
      (name) => name.endsWith('.json') && !name.startsWith('eval-') && !name.startsWith('sweep-'),
    )
    .map((name) => name.replace(/\.json$/, ''))
    .sort()
    .map((docId) => readResult(docId, config))
    .filter((result): result is PipelineResult => result !== null);
}
