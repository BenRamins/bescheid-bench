import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ResolvedConfig } from './config.ts';
import { closeRunLogger, createRunLogger, nullLogger } from './log.ts';

/** P12 — one `createWriteStream` per logger. Nothing else in the suite reads this file. */

function scratchConfig(): ResolvedConfig {
  const dir = mkdtempSync(join(tmpdir(), 'log-test-'));
  return {
    ocrAdapter: 'local',
    llmAdapter: 'fixture',
    extractionModel: '',
    llmBaseUrl: '',
    llmApiKey: '',
    ocrVlmTransport: 'openai',
    ocrVlmBaseUrl: '',
    ocrVlmModel: '',
    ocrVlmApiKey: '',
    dataDir: dir,
    groundTruthDir: dir,
    gateThreshold: 0.85,
    pipelineConcurrency: 1,
    repoRoot: process.cwd(),
  };
}

describe('the run logger', () => {
  it('writes a complete, parseable JSONL file once closed', async () => {
    const logger = createRunLogger(scratchConfig(), 'test-run');
    logger.log({ stage: 'ocr', doc_id: 'doc-1', ok: true, detail: 'text_layer, 1 page(s)' });
    logger.log({ stage: 'classify', doc_id: 'doc-1', ok: true, detail: 'grundsteuer_messbetrag via rules' });
    logger.log({ stage: 'gate', doc_id: 'doc-1', ok: true, detail: 'auto: fine' });
    await closeRunLogger(logger);

    const lines = readFileSync(logger.path, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(3);
    const parsed = lines.map((line) => JSON.parse(line));
    expect(parsed.map((e) => e.stage)).toEqual(['ocr', 'classify', 'gate']);
    for (const event of parsed) {
      expect(event.run_id).toBe('test-run');
      expect(typeof event.at).toBe('string');
      expect(event.doc_id).toBe('doc-1');
    }
  });

  it('leaves nothing unflushed: every logged event survives close, even many of them', async () => {
    const logger = createRunLogger(scratchConfig(), 'test-run-many');
    const n = 200;
    for (let i = 0; i < n; i++) {
      logger.log({ stage: 'pipeline', doc_id: `doc-${i}`, ok: true, detail: 'x' });
    }
    await closeRunLogger(logger);

    const lines = readFileSync(logger.path, 'utf8').trim().split('\n');
    expect(lines).toHaveLength(n);
    expect(lines.every((line) => JSON.parse(line) !== null)).toBe(true);
  });

  it('is a safe no-op on a logger with no registered stream', async () => {
    await expect(closeRunLogger(nullLogger)).resolves.toBeUndefined();
  });
});
