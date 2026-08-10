import { isDocId } from '../contracts/doc-id.ts';
import { SPLITS } from '../contracts/label.ts';
import { activeEncoding, resolveOutputEncoding, toAscii, type OutputEncoding } from './output-encoding.ts';

/**
 * Shared entry-point plumbing for the `scripts/*.ts` commands.
 *
 * The build plan's verifications pipe command output into `head`, `grep` and `wc`,
 * which close the pipe early and would otherwise crash the writer with EPIPE.
 * Every script writes through here so a closed pipe ends the process quietly
 * instead of printing a stack trace over the output being asserted on.
 */

let pipeClosed = false;

/** AMT-61 / BL-A1 — the transliteration boundary. Fired once, on the first write it actually changes. */
let encodingNoticeEmitted = false;
const ENCODING_NOTICE =
  'note: output transliterated to ASCII for capture; OUTPUT_ENCODING=utf8 or --utf8 keeps the original.\n';

function emitEncodingNotice(): void {
  if (encodingNoticeEmitted) return;
  encodingNoticeEmitted = true;
  guard(process.stderr, ENCODING_NOTICE);
}

function guard(stream: NodeJS.WriteStream, text: string): void {
  if (pipeClosed) return;
  const converted = activeEncoding() === 'ascii' ? toAscii(text) : text;
  if (converted !== text) emitEncodingNotice();
  try {
    stream.write(converted);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPIPE') {
      pipeClosed = true;
      return;
    }
    throw error;
  }
}

export function out(text: string): void {
  guard(process.stdout, text);
}

export function outLine(text = ''): void {
  out(text + '\n');
}

export function errLine(text = ''): void {
  guard(process.stderr, text + '\n');
}

/** Print to stderr and exit non-zero. The message is the contract, not a log. */
export function fail(message: string, code = 1): never {
  errLine(message);
  process.exit(code);
}

/** Install EPIPE handlers before any output happens. */
export function installStreamGuards(): void {
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE') {
        pipeClosed = true;
        return;
      }
      throw error;
    });
  }
}

/** Minimal flag parser: `--key=value`, `--flag`, and bare positional arguments. */
export interface ParsedArgs {
  positionals: string[];
  flags: Record<string, string | true>;
}

export function parseArgs(argv: string[] = process.argv.slice(2)): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | true> = {};
  for (const token of argv) {
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      if (eq === -1) flags[body] = true;
      else flags[body.slice(0, eq)] = body.slice(eq + 1);
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

export function flagString(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags[name];
  return typeof value === 'string' ? value : undefined;
}

export function flagNumber(args: ParsedArgs, name: string, fallback: number): number {
  const raw = flagString(args, name);
  if (raw === undefined) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * A positional `<doc-id>` that is safe to turn into a path.
 *
 * Every single-document script joins its argument into `$DATA_DIR/...`, and
 * `path.join` normalises `..` rather than refusing it — so `pnpm explain
 * ../../golden/labels` reads outside the data directory and the `.json` suffix
 * is the only bound. Self-inflicted rather than adversarial (the operator types
 * it), but it fails *silently* today, which is the part worth fixing: a typo
 * should say so, not quietly read the wrong file.
 */
export function requireDocId(value: string | undefined, usage: string): string {
  if (value === undefined) fail(usage);
  if (!isDocId(value)) {
    fail(
      `invalid doc-id ${JSON.stringify(value)} — expected a simple filename token ` +
        '(A-Z a-z 0-9 . _ -, starting alphanumeric). Nothing was read.',
    );
  }
  return value;
}

/**
 * Collapse a reason to one line, never ending in a colon or a dangling dash.
 *
 * Moved here from `src/gate/queue.ts` — A3. `src/eval/explain.ts` is the third
 * consumer (after `pnpm queue` and the operator console's queue view read the
 * shape, not the function), and importing it from `queue.ts` would have created
 * an eval→gate edge that does not otherwise exist; `explain.ts` imports only
 * `contracts/result`, `confidence/combine` and `confidence/signals`. `cli.ts`
 * is shared entry-point plumbing every one of these already sits beside.
 *
 * On an ASCII-encoding run — AMT-61 / BL-A1 — `limit` is measured against the
 * *rendered* length instead of the raw one, so a reason carrying `§` or
 * umlauts cannot grow past the caller's budget once `guard()` transliterates
 * it; the truncated tail is sliced from that same rendered form (ellipsis
 * `...`, not `…`, so it survives its own idempotent re-transliteration at the
 * write boundary unchanged). A UTF-8 run does not gain or lose anything here:
 * `resolveOutputEncoding()` reads the real process by default but is
 * parameterised so a test can drive both branches without touching it —
 * unconditionally rendering, mode or no, was tried first and reverted: a long
 * `gate_reason` that merely needs truncating would come out ASCII even on a
 * UTF-8 run, mangling exactly the browser-adjacent surfaces (the console's
 * spawned `pnpm queue`, pinned to `utf8`) this fix must leave alone.
 */
export function oneLine(
  reason: string,
  limit = 132,
  encoding: OutputEncoding = resolveOutputEncoding(),
): string {
  const flat = reason.replace(/\s+/g, ' ').trim();
  const clipped =
    encoding === 'ascii' ? clipRendered(flat, limit) : clipRaw(flat, limit);
  return clipped.replace(/[:\-–—]+$/, '').trimEnd();
}

function clipRaw(flat: string, limit: number): string {
  return flat.length <= limit ? flat : `${flat.slice(0, limit - 1).trimEnd()}…`;
}

function clipRendered(flat: string, limit: number): string {
  const rendered = toAscii(flat);
  return rendered.length <= limit ? flat : `${rendered.slice(0, Math.max(0, limit - 3)).trimEnd()}...`;
}

/** A `--split` that names a real split, rather than becoming part of a path. */
export function requireSplit(value: string | undefined, fallback: string): string {
  if (value === undefined) return fallback;
  if (!(SPLITS as readonly string[]).includes(value)) {
    fail(`unknown split ${JSON.stringify(value)} — expected one of ${SPLITS.join(', ')}`);
  }
  return value;
}
