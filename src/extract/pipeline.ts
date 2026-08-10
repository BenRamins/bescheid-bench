import type { PipelineResult } from '../contracts/result.ts';
import { classifyDocument, type ClassifyOptions } from '../classify/classify.ts';
import { readManifest, type Manifest } from '../corpus/manifest.ts';
import { assignSplit } from '../corpus/split.ts';
import { selectLlmAdapter } from '../llm/select.ts';
import { LlmUnavailable, SchemaViolation, type LlmAdapter } from '../llm/types.ts';
import { analyzeDocument, documentPath } from '../ocr/analyze.ts';
import { decideSecondOpinion, readLetterheadAgain } from '../ocr/second-opinion.ts';
import { createVlmAdapter } from '../ocr/vlm.ts';
import { ocrConfidence, ocrText, type OcrAdapter } from '../ocr/types.ts';
import { resolveLand } from '../rules/land.ts';
import { resolveConfig, type ResolvedConfig } from '../meta/config.ts';
import { nullLogger, type RunLogger } from '../meta/log.ts';
import { deriveDeadline, type DeadlineDerivation } from '../rules/deadline.ts';
import { runChecks, type Check } from '../rules/checks.ts';
import { computeSignals, ocrConfidenceForFields } from '../confidence/signals.ts';
import { gate } from '../gate/gate.ts';
import { extractAuthority, vlmSourcedField } from './authority.ts';
import { EXTRACT_PROMPT_VERSION, extractFields } from './extract.ts';
import { writeResult } from './results.ts';

/**
 * One document, end to end: OCR → classify → extract → write.
 *
 * Classification runs *before* extraction (F4 spec rule 4), so a document that
 * is not a Verwaltungsakt never has fields pulled out of it and never acquires a
 * statutory deadline it does not have.
 *
 * F6 adds the deadline to this chain and F7 the checks, signals and gate.
 */

export interface ProcessOptions {
  config?: ResolvedConfig;
  manifest?: Manifest;
  adapter?: LlmAdapter;
  /**
   * Which OCR engine reads the page — R9b.
   *
   * Absent, the configured one is selected as before. Passed, the *same*
   * extraction pipeline runs over a different engine's text, which is the only
   * way to attribute a difference in field metrics to the OCR rather than to
   * anything downstream of it.
   */
  ocrAdapter?: OcrAdapter;
  /**
   * What the classifier is allowed to answer — V2.T1.
   *
   * Absent, every DocType is on offer, which is run 2's behaviour unchanged.
   * `{ outOfDomain: false }` removes `kommunale_vorlage`, so a real council
   * paper has to be placed by evidence or refused rather than routed to an enum
   * value that hardcodes `unresolved`.
   */
  classify?: ClassifyOptions;
  /**
   * The selective second opinion on a low-confidence letterhead — V3.
   *
   * **Off unless asked.** V3.T3 measured it and the default stayed off; see
   * `src/ocr/second-opinion.ts` and the V3 run record. `pnpm eval:authority-ab`
   * turns it on for one arm of a measurement, which is the only caller.
   *
   * `transcribe` is injectable so a test can drive the whole path — trigger,
   * crop, re-read, replacement, confidence — without a vision model.
   */
  secondOpinion?: {
    enabled: boolean;
    transcribe?: (image: Uint8Array, mime: string) => Promise<string>;
  };
  /** Do not write the result file; used by tests that only want the value. */
  dryRun?: boolean;
  /** Structured stage logging — F9 spec rule 5. */
  logger?: RunLogger;
}

export interface ProcessOutcome {
  result: PipelineResult | null;
  /** Set when extraction was refused; no result file was written. */
  violation: SchemaViolation | null;
  /**
   * Set when the model could not be asked at all — the server was down, the
   * request exceeded its context window, it answered an error.
   *
   * Kept apart from `violation` because they are different facts about
   * different things. A `SchemaViolation` is a statement about *this document*:
   * the model looked at it and could not produce valid fields. This is a
   * statement about the *infrastructure*, and it says nothing whatever about
   * the document — which is why neither writes a result file, and why a run
   * summary must never fold the two counts together.
   */
  unavailable: LlmUnavailable | null;
  skippedReason: string | null;
}

export async function processDocument(
  docId: string,
  options: ProcessOptions = {},
): Promise<ProcessOutcome> {
  const config = options.config ?? resolveConfig();
  const manifest = options.manifest ?? readManifest();
  const tier = manifest.documents.find((row) => row.doc_id === docId)?.tier ?? 'unknown';

  const logger = options.logger ?? nullLogger;
  const started = Date.now();

  const { result: ocr } = await analyzeDocument(docId, {
    config,
    manifest,
    ...(options.ocrAdapter === undefined ? {} : { adapter: options.ocrAdapter }),
  });
  logger.log({
    stage: 'ocr',
    doc_id: docId,
    ok: ocr.failure === null,
    detail: ocr.failure === null ? `${ocr.source}, ${ocr.pages.length} page(s)` : ocr.failure.reason,
    ms: Date.now() - started,
  });

  const adapter = options.adapter ?? (await selectLlmAdapter(config)).adapter;

  const base = {
    doc_id: docId,
    sha256: ocr.sha256,
    split: assignSplit(docId),
    tier,
    extracted_at: new Date().toISOString(),
  } as const;

  /**
   * The derivation for a document that never got as far as having one. Recorded
   * rather than omitted: `service_assumption` and `deadline_status` are on every
   * result, so a reader never has to guess whether a missing deadline means
   * "unresolved" or "nobody looked".
   */
  const noDeadline = (reason: string): DeadlineDerivation => ({
    deadline_end: null,
    rule_applied: 'none — the document produced no fields to derive from',
    service_assumption: 'ordinary_post',
    service_date: null,
    steps: [],
    status: 'unresolved',
    bundesland: null,
    unresolved_reason: reason,
  });

  const flatten = (derivation: DeadlineDerivation) => ({
    deadline_end: derivation.deadline_end,
    deadline_status: derivation.status,
    rule_applied: derivation.rule_applied,
    service_assumption: derivation.service_assumption,
    service_date: derivation.service_date,
    steps: derivation.steps,
    bundesland: derivation.bundesland,
    unresolved_reason: derivation.unresolved_reason,
  });

  /** Signals and the gate, computed the same way on every path out of here. */
  const decide = (
    fields: Parameters<typeof computeSignals>[0]['fields'],
    repaired: boolean,
    checks: Check[],
    deadline: DeadlineDerivation,
  ) => {
    const signals = computeSignals({
      // V3.T2 — a field the vision model sourced carries no OCR confidence, and
      // that absence makes the *document* unmeasured rather than being averaged
      // away. The gate then holds it, which is the intended cost.
      ocrConfidence: ocrConfidenceForFields(ocrConfidence(ocr), fields),
      ocrFailed: ocr.failure !== null,
      fields,
      repaired,
      checks,
    });
    return {
      signals,
      ...gate({
        signals,
        checks,
        deadlineStatus: deadline.status,
        deadlineUnresolvedReason: deadline.unresolved_reason,
        threshold: config.gateThreshold,
      }),
    };
  };

  /**
   * The model could not be asked. No result file — R10's reasoning applies just
   * as much here: a document present in the results with null fields would be
   * counted as a *refusal* by the gate metrics, when nothing about the document
   * was ever assessed. Absent is the honest state, and `evaluateSplit` already
   * reports it as `unprocessed`.
   *
   * Returned rather than thrown so one long document, or a server restarted
   * mid-run, costs that document instead of the other forty. `src/extract/batch.ts`
   * is what decides when enough of these have happened to stop.
   */
  const unavailable = (error: LlmUnavailable, stage: 'classify' | 'extract'): ProcessOutcome => {
    logger.log({
      stage,
      doc_id: docId,
      ok: false,
      detail: `LlmUnavailable: ${error.message}`,
      ms: Date.now() - started,
    });
    return { result: null, violation: null, unavailable: error, skippedReason: 'llm_unavailable' };
  };

  const provenance = {
    ocr_adapter: ocr.adapter,
    ocr_source: ocr.source,
    ocr_confidence: ocrConfidence(ocr),
    llm_adapter: adapter.name,
    llm_mode: 'not consulted',
    model: 'none',
    endpoint: null,
    prompt_version: EXTRACT_PROMPT_VERSION,
    repaired: false,
  };

  // A file OCR could not open has no DocType and no fields. That is a result,
  // not an error — F3 spec rule 4.
  if (ocr.failure !== null) {
    const deadline = noDeadline(
      `OCR failed (${ocr.failure.reason}): ${ocr.failure.message}, so there is no Bescheiddatum`,
    );
    const checks = runChecks({ fields: null, deadline, ocrSource: ocr.source });
    const result: PipelineResult = {
      ...base,
      doctype: 'unknown',
      doctype_reason: `OCR failed (${ocr.failure.reason}): ${ocr.failure.message}`,
      fields: null,
      ...flatten(deadline),
      checks,
      ...decide(null, false, checks, deadline),
      provenance,
    };
    if (options.dryRun !== true) writeResult(result, config);
    logger.log({
      stage: 'gate',
      doc_id: docId,
      ok: false,
      detail: `${result.gate_decision}: ${result.gate_reason}`,
      ms: Date.now() - started,
    });
    return { result, violation: null, unavailable: null, skippedReason: ocr.failure.reason };
  }

  // Classification consults the model too, and it sits outside the try below —
  // so an unreachable server here used to take the whole run down before a
  // single document had been extracted.
  let classification;
  try {
    classification = await classifyDocument(ocr, adapter, options.classify ?? {});
  } catch (error) {
    if (error instanceof LlmUnavailable) return unavailable(error, 'classify');
    throw error;
  }

  logger.log({
    stage: 'classify',
    doc_id: docId,
    ok: classification.doctype !== 'unknown',
    detail: `${classification.doctype} via ${classification.decided_by}`,
  });

  // F4 spec rule 4: an unknown DocType short-circuits before extraction.
  if (classification.doctype === 'unknown') {
    const deadline = noDeadline(
      `the DocType is unknown, so no statutory branch applies: ${classification.reason}`,
    );
    const checks = runChecks({ fields: null, deadline, ocrSource: ocr.source });
    const result: PipelineResult = {
      ...base,
      doctype: 'unknown',
      doctype_reason: classification.reason,
      fields: null,
      ...flatten(deadline),
      checks,
      ...decide(null, false, checks, deadline),
      provenance,
    };
    if (options.dryRun !== true) writeResult(result, config);
    logger.log({
      stage: 'gate',
      doc_id: docId,
      ok: false,
      detail: `${result.gate_decision}: ${result.gate_reason}`,
      ms: Date.now() - started,
    });
    return { result, violation: null, unavailable: null, skippedReason: 'doctype_unknown' };
  }

  try {
    const extraction = await extractFields(ocr, adapter);
    logger.log({
      stage: 'extract',
      doc_id: docId,
      ok: true,
      detail: `${extraction.mode}${extraction.repaired ? ' (repaired)' : ''}`,
    });

    // Every field records which engine read the text behind it — V3.T2. Set for
    // all three before the second opinion runs, so the one it may replace is the
    // only field whose marker differs from the document's own OCR source.
    for (const field of Object.values(extraction.fields)) {
      field.source_engine = ocr.source === 'none' ? 'tesseract' : ocr.source;
      field.ocr_confidence = ocrConfidence(ocr);
    }

    // V3.T1 — the selective second opinion. Runs *after* extraction, on one
    // region, for one field, and only when tesseract's own confidence over the
    // letterhead is low. It can never widen the blast radius beyond
    // `issuing_authority`: nothing else here reads its output.
    if (options.secondOpinion?.enabled === true) {
      const decision = decideSecondOpinion(ocr);
      logger.log({
        stage: 'ocr',
        doc_id: docId,
        ok: true,
        detail: `second opinion ${decision.fire ? 'fired' : 'skipped'}: ${decision.reason}`,
      });

      if (decision.fire) {
        // Bound once, and only on a document that actually fires — a process
        // that never needs the vision model never probes for it.
        //
        // Binding can fail outright: `createVlmAdapter` raises when no endpoint
        // serves the configured model, which is the ordinary state of a machine
        // that has not loaded one. That must cost the *fallback*, not the
        // document — the whole premise here is that tesseract's answer is still
        // there to fall back to, and a fallback that can take the run down is
        // worse than the failure it was added to repair.
        let transcribe: ((image: Uint8Array, mime: string) => Promise<string>) | null = null;
        try {
          const vlm = options.secondOpinion.transcribe ?? (await createVlmAdapter(config));
          transcribe =
            typeof vlm === 'function' ? vlm : (i: Uint8Array, m: string) => vlm.transcribe(i, m);
        } catch (error) {
          logger.log({
            stage: 'ocr',
            doc_id: docId,
            ok: false,
            detail: `second opinion unavailable, keeping tesseract's reading: ${String(error)}`,
          });
        }

        const reading =
          transcribe === null
            ? null
            : await readLetterheadAgain(documentPath(config, docId), { transcribe });
        const answer = reading === null ? null : await extractAuthority(reading.text, adapter);

        if (reading !== null && answer !== null) {
          extraction.fields.issuing_authority = vlmSourcedField(answer.value, reading.text);
          logger.log({
            stage: 'extract',
            doc_id: docId,
            ok: true,
            detail:
              `issuing_authority re-read by ${reading.engine} via ${answer.prompt_version}: ` +
              `"${answer.value}" — ocr_confidence null, so the document stays held`,
          });
        }
      }
    }

    // Resolved once, here, and threaded into both consumers — R2. The deadline
    // engine and the checks used to resolve the same string independently, which
    // is two chances to disagree about the one input neither can verify. This is
    // also the only place with the page text to hand, which the sender-anchored
    // methods in `src/rules/land.ts` need.
    const land = resolveLand(extraction.fields.issuing_authority.value, ocrText(ocr));

    // The deadline is derived, never extracted — F6 spec. It reads the fields
    // the model produced, so a wrong authority or date shows up here as
    // `unresolved` rather than as a confident wrong date.
    const deadline = deriveDeadline({
      doctype: classification.doctype,
      bescheid_date: extraction.fields.bescheid_date.value,
      authority: extraction.fields.issuing_authority.value,
      land,
    });

    logger.log({
      stage: 'deadline',
      doc_id: docId,
      ok: deadline.status === 'resolved',
      detail:
        deadline.status === 'resolved'
          ? `${deadline.deadline_end} under ${deadline.rule_applied}`
          : (deadline.unresolved_reason ?? 'unresolved'),
    });

    // `ocr.source` decides whether `values_supported_by_page` is corroboration
    // or merely an echo of what the document said about itself — see CheckInput.
    const checks = runChecks({ fields: extraction.fields, deadline, land, ocrSource: ocr.source });
    const result: PipelineResult = {
      ...base,
      doctype: classification.doctype,
      doctype_reason: classification.reason,
      fields: extraction.fields,
      ...flatten(deadline),
      checks,
      ...decide(extraction.fields, extraction.repaired, checks, deadline),
      provenance: {
        ...provenance,
        llm_mode: extraction.mode,
        model: extraction.model,
        endpoint: extraction.endpoint ?? null,
        prompt_version: extraction.prompt_version,
        repaired: extraction.repaired,
      },
    };
    if (options.dryRun !== true) writeResult(result, config);
    logger.log({
      stage: 'gate',
      doc_id: docId,
      ok: result.gate_decision === 'auto',
      detail: `${result.gate_decision}: ${result.gate_reason}`,
      ms: Date.now() - started,
    });
    return { result, violation: null, unavailable: null, skippedReason: null };
  } catch (error) {
    if (error instanceof LlmUnavailable) return unavailable(error, 'extract');
    if (error instanceof SchemaViolation) {
      logger.log({
        stage: 'extract',
        doc_id: docId,
        ok: false,
        detail: `SchemaViolation: ${error.message}`,
        ms: Date.now() - started,
      });
      // Spec rule 3: no result file is written. The document is absent from the
      // results rather than present with plausible-looking rubbish in it.
      return {
        result: null,
        violation: error,
        unavailable: null,
        skippedReason: 'schema_violation',
      };
    }
    throw error;
  }
}
