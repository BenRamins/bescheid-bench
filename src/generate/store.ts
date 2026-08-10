import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataPaths, resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { GeneratedDocumentSchema, type GeneratedDocument } from './generate.ts';

/**
 * `$DATA_DIR/generated/<doc_id>.json` — where generated text lives.
 *
 * **Deliberately not inside `results/`.** `readAllResults` reads that directory
 * flat and every metric in the repo is computed from what it returns; a second
 * kind of file landing there would change what those metrics are computed over.
 * The same reasoning that put experiment output in `runs/` (V2.T1) puts
 * generated text here.
 *
 * Only generated documents are stored. A document the gate held has no file
 * here at all — not a file with an empty summary, not a stub recording that it
 * was skipped. `generateAll` returns the skipped list to its caller, which is
 * where a count belongs; on disk, absence is the honest state.
 */

export function generatedDir(config: ResolvedConfig = resolveConfig()): string {
  // Composed from the canonical `$DATA_DIR` accessor rather than from
  // `config.dataDir` directly, so this directory moves with `$DATA_DIR` under
  // `pnpm test` exactly like every other one.
  return join(dataPaths(config).root, 'generated');
}

export function generatedPath(config: ResolvedConfig, docId: string): string {
  return join(generatedDir(config), `${docId}.json`);
}

export function writeGenerated(
  document: GeneratedDocument,
  config: ResolvedConfig = resolveConfig(),
): void {
  mkdirSync(generatedDir(config), { recursive: true });
  writeFileSync(
    generatedPath(config, document.doc_id),
    JSON.stringify(document, null, 2) + '\n',
    'utf8',
  );
}

export function readGenerated(
  docId: string,
  config: ResolvedConfig = resolveConfig(),
): GeneratedDocument | null {
  const path = generatedPath(config, docId);
  if (!existsSync(path)) return null;
  const parsed = GeneratedDocumentSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
  return parsed.success ? parsed.data : null;
}

/** Every generated document on disk, sorted by doc_id so output is stable. */
export function readAllGenerated(config: ResolvedConfig = resolveConfig()): GeneratedDocument[] {
  const dir = generatedDir(config);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.replace(/\.json$/, ''))
    .sort()
    .map((docId) => readGenerated(docId, config))
    .filter((document): document is GeneratedDocument => document !== null);
}
