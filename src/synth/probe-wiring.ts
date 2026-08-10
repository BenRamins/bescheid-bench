import { analyzeDocument } from '../ocr/analyze.ts';
import { ocrText } from '../ocr/types.ts';
import { resolveAuthority } from '../rules/authorities.ts';
import type { ProbeInputs } from './probe.ts';

/**
 * Wires the capability probe to the pipeline as it exists.
 *
 * `ocrText` is the real adapter from F3.S1.
 *
 * `gateDecision` is the branch of the gate that M2 can already answer honestly:
 * F6 spec rule 5 says an authority that cannot be mapped to a Bundesland yields
 * `status: unresolved`, and F7 spec rule 6 says an unresolved deadline forces
 * `needs_review` regardless of any signal value. So a document whose letterhead
 * no longer resolves to a known authority is held, and so is one OCR could not
 * open at all. F7.S2 re-points this at the full three-signal gate, which is
 * strictly more capable — it can only hold *more*.
 */
export async function probeInputsFromPipeline(): Promise<ProbeInputs> {
  const cache = new Map<string, { text: string; held: boolean }>();

  const load = async (docId: string): Promise<{ text: string; held: boolean }> => {
    const hit = cache.get(docId);
    if (hit !== undefined) return hit;

    const { result } = await analyzeDocument(docId);
    if (result.failure !== null) {
      const failed = { text: '', held: true };
      cache.set(docId, failed);
      return failed;
    }

    // Reads the letterhead region because the probe is about M2's *gate*, not
    // about resolving a Land. The production deadline path never used this
    // region — see the presentational note in `src/ocr/regions.ts` (R7) — and
    // R2's Land resolution is anchored on the authority's own name instead.
    const letterhead = result.pages
      .flatMap((page) => page.regions)
      .filter((region) => region.kind === 'letterhead')
      .map((region) => region.text)
      .join('\n');

    const entry = {
      text: ocrText(result),
      held: resolveAuthority(letterhead) === undefined,
    };
    cache.set(docId, entry);
    return entry;
  };

  return {
    ocrText: async (docId) => (await load(docId)).text,
    gateDecision: async (docId) => ((await load(docId)).held ? 'needs_review' : 'auto'),
  };
}
