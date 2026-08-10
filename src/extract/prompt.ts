import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoPaths } from '../meta/config.ts';
import { DOCUMENT_END, DOCUMENT_START } from '../llm/types.ts';

/**
 * Prompt loading — F5 spec rule 2.
 *
 * Prompts live at `prompts/<name>.v<N>.md`, are referenced by version on every
 * result, and are **never edited in place**: a change is a new file. That is
 * what makes a metric comparable across runs — a number computed with
 * `extract.v1` and a number computed with `extract.v2` are different numbers,
 * and the result file has to say which one it is.
 */

const cache = new Map<string, string>();

export function promptPath(version: string): string {
  return join(repoPaths.prompts, `${version}.md`);
}

export function loadPrompt(version: string): string {
  const hit = cache.get(version);
  if (hit !== undefined) return hit;

  const path = promptPath(version);
  if (!existsSync(path)) {
    throw new Error(`prompt ${version} not found at ${path}`);
  }
  // Normalise line endings before looking for the fence. `core.autocrlf` is on
  // by default on Windows, so a checkout there puts `\r\n---\r\n` on disk and a
  // search for `\n---\n` misses — which used to send the reader-facing header to
  // the model and stamp the result with a prompt version it did not use. Two
  // hosts at one commit must send the same bytes for `extract.v1` to mean
  // anything. (`src/meta/smoke.ts` exports `splitLines` for the same class.)
  const source = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

  // Everything above the `---` fence is documentation for the reader; the model
  // sees only the template below it.
  const fence = source.indexOf('\n---\n');
  const template = (fence === -1 ? source : source.slice(fence + 5)).trim();
  cache.set(version, template);
  return template;
}

/** Substitute the document into a prompt template. */
export function renderPrompt(version: string, document: string): string {
  const template = loadPrompt(version);
  // The replacement is a *function* on purpose. With a string replacement,
  // `$&`, `` $` ``, `$'` and `$$` inside the document are substitution
  // directives rather than literal text — so a Bescheid containing `` $` ``
  // splices the instruction block, fences included, back into the middle of its
  // own text and the delimiter convention stops meaning anything. A function
  // replacement is taken verbatim.
  if (template.includes('{{DOCUMENT}}')) return template.replace('{{DOCUMENT}}', () => document);
  return `${template}\n\n${DOCUMENT_START}\n${document}\n${DOCUMENT_END}\n`;
}

/** Tests reload prompts from disk. */
export function clearPromptCache(): void {
  cache.clear();
}
