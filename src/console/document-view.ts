import { COMBINATION_RULE } from '../confidence/combine.ts';
import { lowestSignals, type SignalName } from '../confidence/signals.ts';
import { isDocId } from '../contracts/doc-id.ts';
import type { PipelineResult } from '../contracts/result.ts';
import { provenanceBanner } from '../eval/report.ts';
import { readAllResults, readResult } from '../extract/results.ts';
import { readLabels } from '../golden/labels.ts';
import type { ResolvedConfig } from '../meta/config.ts';
import { readCachedOcr } from '../ocr/analyze.ts';
import { ocrText as pageTextOf } from '../ocr/types.ts';

/**
 * `src/console/document-view.ts` — OC-09 (routes around backlog item A1 —
 * the CLI issue itself stays open).
 *
 * `GET /api/documents` and `GET /api/document/:docId` render one document's
 * whole `PipelineResult` — the same file `pnpm explain` reads — as data for a
 * browser page. Per PRD § The one architectural rule, nothing here recomputes
 * a signal, a check, a step or the gate decision: `result` is passed through
 * whole, plus two lookups (`lowestSignals`, the OCR cache text `source_span`
 * offsets are measured against) that are themselves existing pure functions,
 * never a second implementation of what they return.
 */

// ---- The document list, filterable client-side by tier and gate decision ---

export interface DocumentListEntry {
  readonly docId: string;
  readonly tier: string;
  readonly doctype: string;
  readonly gateDecision: PipelineResult['gate_decision'];
  readonly confidence: number;
}

export interface DocumentListBody {
  readonly banner: string;
  readonly documents: readonly DocumentListEntry[];
}

/** `GET /api/documents` — the picker issue 09 asks for. */
export function buildDocumentList(config: ResolvedConfig): DocumentListBody {
  return {
    banner: provenanceBanner(readLabels()),
    documents: readAllResults(config).map((result) => ({
      docId: result.doc_id,
      tier: result.tier,
      doctype: result.doctype,
      gateDecision: result.gate_decision,
      confidence: result.document_confidence,
    })),
  };
}

// ---- One document's detail and derivation trace ----------------------------

export interface DocumentViewBody {
  readonly banner: string;
  /** The whole result, unmodified — `pnpm explain <doc-id>` reads the same object. */
  readonly result: PipelineResult;
  /** Named once here so the client never re-derives it — `lowestSignals(result.signals).names`. */
  readonly lowestSignals: readonly SignalName[];
  /** Static prose, never a number — `src/confidence/combine.ts`'s own explanation of the minimum rule. */
  readonly combinationRule: string;
  /** The text `source_span` offsets are measured against, or `null` if the OCR cache entry is gone or stale. */
  readonly ocrText: string | null;
}

export type DocumentViewResult =
  | { readonly ok: true; readonly body: DocumentViewBody }
  | { readonly ok: false; readonly status: 400; readonly message: string }
  | { readonly ok: false; readonly status: 404; readonly message: string; readonly banner: string };

/**
 * Matches `requireDocId`'s own message (`src/meta/cli.ts`) so the CLI and the
 * console read as one contract — but validated with the `isDocId` predicate it
 * is built on, not `requireDocId` itself, which calls `process.exit` on
 * failure. That is correct for a one-shot CLI process and fatal for a server
 * that must answer 400 to one bad request and keep serving the next one.
 */
function invalidDocIdMessage(raw: string): string {
  return (
    `invalid doc-id ${JSON.stringify(raw)} — expected a simple filename token ` +
    '(A-Z a-z 0-9 . _ -, starting alphanumeric). Nothing was read.'
  );
}

/**
 * `GET /api/document/:docId`. `rawDocId` is whatever the request path carried
 * after `/api/document/`, still percent-encoded — decoded here, once, before
 * the `isDocId` check, so a traversal attempt in any encoding is rejected by
 * the same regex rather than needing its own case: the pattern has no `/`,
 * `\` or `%` in it, so a decoded `../../.env` fails it exactly like a raw one.
 */
export function buildDocumentView(config: ResolvedConfig, rawDocId: string): DocumentViewResult {
  let docId: string;
  try {
    docId = decodeURIComponent(rawDocId);
  } catch {
    return { ok: false, status: 400, message: invalidDocIdMessage(rawDocId) };
  }

  if (!isDocId(docId)) {
    return { ok: false, status: 400, message: invalidDocIdMessage(docId) };
  }

  const banner = provenanceBanner(readLabels());
  const result = readResult(docId, config);
  if (result === null) {
    return {
      ok: false,
      status: 404,
      message: `no result for ${docId} — run \`pnpm pipeline\` first`,
      banner,
    };
  }

  const ocr = readCachedOcr(config, result.doc_id, result.sha256);

  return {
    ok: true,
    body: {
      banner,
      result,
      lowestSignals: lowestSignals(result.signals).names,
      combinationRule: COMBINATION_RULE,
      ocrText: ocr === null ? null : pageTextOf(ocr),
    },
  };
}
