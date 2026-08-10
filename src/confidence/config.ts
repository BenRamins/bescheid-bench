import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { repoPaths } from '../meta/config.ts';
import { isIsoDate } from '../rules/dates.ts';

/**
 * The tuning constants behind the three signals, loaded from
 * `config/confidence.json`.
 *
 * Every number that can move a gate decision lives in one file a reader can
 * open, with the reasoning next to it. A constant buried in source is a constant
 * nobody audits.
 */

export const ConfidenceConfigSchema = z.object({
  text_layer_confidence: z.number().min(0).max(1),
  repair_penalty: z.number().min(0).max(1),
  unsupported_value_penalty: z.number().min(0).max(1),
  hard_failure_ceiling: z.number().min(0).max(1),
  earliest_plausible_bescheid_date: z.string().refine(isIsoDate, {
    message: 'must be an ISO YYYY-MM-DD date',
  }),
  max_days_bescheid_date_in_future: z.number().int().positive(),
  /** V3 — the letterhead confidence below which the vision model is consulted. */
  letterhead_second_opinion_threshold: z.number().min(0).max(1),
});

export type ConfidenceConfig = z.infer<typeof ConfidenceConfigSchema>;

let cached: ConfidenceConfig | null = null;

export function confidenceConfig(): ConfidenceConfig {
  cached ??= ConfidenceConfigSchema.parse(
    JSON.parse(readFileSync(join(repoPaths.config, 'confidence.json'), 'utf8')),
  );
  return cached;
}
