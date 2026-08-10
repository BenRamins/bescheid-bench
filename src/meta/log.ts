import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { join } from 'node:path';
import { dataPaths, type ResolvedConfig } from './config.ts';

/**
 * Structured stage logging — F9 spec rule 5.
 *
 * One JSONL line per stage per document at
 * `$DATA_DIR/logs/run-<run_id>.jsonl`. This is the record that answers "what
 * did the pipeline actually do to document X" after the fact, without rerunning
 * anything, and it is the only surface where per-document timing lives.
 *
 * Writes go through one `createWriteStream` per logger rather than one
 * `appendFileSync` per event (P12) — up to five open/write/close syscalls per
 * document, 50,000 at run-2 scale. `closeRunLogger` must be awaited before the
 * process exits: `process.exit` does not flush pending async fs writes, and
 * `createWriteStream` opens its fd eagerly, so (documented behaviour change)
 * a run that fails before writing a single event now leaves an empty
 * `run-*.jsonl` where the old `appendFileSync` shape left no file at all.
 */

export type Stage = 'ocr' | 'classify' | 'extract' | 'deadline' | 'gate' | 'pipeline';

export interface StageEvent {
  run_id: string;
  at: string;
  stage: Stage;
  doc_id: string;
  ok: boolean;
  detail: string;
  ms?: number;
}

export interface RunLogger {
  runId: string;
  path: string;
  log(event: Omit<StageEvent, 'run_id' | 'at'>): void;
}

/** A run id derived from the clock, short enough to type. */
export function newRunId(now: Date = new Date()): string {
  return now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z').toLowerCase();
}

/** Each logger's underlying stream, kept out of `RunLogger` itself — see `closeRunLogger`. */
const streams = new WeakMap<RunLogger, WriteStream>();

export function createRunLogger(config: ResolvedConfig, runId = newRunId()): RunLogger {
  const dir = dataPaths(config).logs;
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `run-${runId}.jsonl`);

  const stream = createWriteStream(path, { flags: 'a', encoding: 'utf8' });
  // A write failure is otherwise an unhandled async 'error' event, which
  // crashes the process from wherever the event loop happens to be —
  // `installStreamGuards()` (src/meta/cli.ts) covers stdout/stderr only, and
  // `appendFileSync` used to throw synchronously at the `log()` call site
  // instead. Naming the path here is strictly more than the default
  // uncaught-error crash would say.
  stream.on('error', (error: NodeJS.ErrnoException) => {
    throw new Error(`stage log write failed: ${path}: ${error.message}`, { cause: error });
  });

  const logger: RunLogger = {
    runId,
    path,
    log(event) {
      const line: StageEvent = { run_id: runId, at: new Date().toISOString(), ...event };
      stream.write(JSON.stringify(line) + '\n');
    },
  };
  streams.set(logger, stream);
  return logger;
}

/**
 * Flush and close a logger's stream. Await this before the process exits —
 * see the module docblock. A separate export rather than a method on
 * `RunLogger` itself: that interface is also `nullLogger`'s shape, and is
 * referenced by `ProcessOptions.logger` (`src/extract/pipeline.ts`) and
 * `BatchOptions.logger` (`src/extract/batch.ts`), none of which should have
 * to carry a close method most callers never use. A no-op for `nullLogger` or
 * any other logger with no registered stream.
 */
export async function closeRunLogger(logger: RunLogger): Promise<void> {
  const stream = streams.get(logger);
  if (stream === undefined) return;
  await new Promise<void>((resolve) => stream.end(resolve));
}

/** A logger that writes nothing, for callers that do not want a log file. */
export const nullLogger: RunLogger = {
  runId: 'none',
  path: '',
  log: () => undefined,
};
