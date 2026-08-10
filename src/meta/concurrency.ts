/**
 * Bounded-width concurrency for a document loop — AMT-65 / BL-P5.
 *
 * `mapWithConcurrency` runs `fn` over `items` with at most `width` calls in
 * flight and returns results in input order regardless of completion order.
 * `mapWithConcurrencyUntil` adds an early-stop seam for `src/extract/batch.ts`'s
 * breaker, which needs to know which items were never even dispatched. It is a
 * second export rather than an optional callback on the first, so
 * `mapWithConcurrency` stays trivially testable.
 *
 * At `width <= 1` both functions run a plain sequential `for` loop rather than
 * a pool of one, so the width-1 path — today's only shipped behaviour — is
 * provably the same shape as the hand-written loops it replaces.
 *
 * The pool itself is `Promise.all` over N worker closures, each pulling the
 * next index off a shared cursor: `AbortController`, `setInterval` and
 * `queueMicrotask` are not in this repo's eslint globals allowlist
 * (`eslint.config.js:22-33`), and `no-floating-promises` is off, so the workers
 * are collected into an array and awaited together rather than left to run
 * unobserved.
 */

function clampWidth(width: number, itemCount: number): number {
  const floored = Number.isFinite(width) ? Math.floor(width) : 1;
  const atLeastOne = Math.max(1, floored);
  return itemCount > 0 ? Math.min(atLeastOne, itemCount) : atLeastOne;
}

function rangeFrom(start: number, end: number): number[] {
  const out: number[] = [];
  for (let i = start; i < end; i++) out.push(i);
  return out;
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  width: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const clamped = clampWidth(width, items.length);
  const results: R[] = new Array(items.length);

  if (clamped <= 1) {
    for (let i = 0; i < items.length; i++) {
      // i is bounded by items.length by construction — the repo's items[i]!
      // idiom (src/synth/content.ts) for a loop index noUncheckedIndexedAccess
      // cannot see is safe here.
      results[i] = await fn(items[i]!, i);
    }
    return results;
  }

  let cursor = 0;
  const workers = Array.from({ length: clamped }, async () => {
    for (;;) {
      const i = cursor;
      if (i >= items.length) return;
      cursor += 1;
      results[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return results;
}

export interface ConcurrencyUntilResult<R> {
  /** Result per item, in input order. `undefined` at an index never dispatched. */
  readonly results: ReadonlyArray<R | undefined>;
  /** Indices never dispatched: ascending, and always a suffix of `items`. */
  readonly skippedIndices: readonly number[];
}

/**
 * Like `mapWithConcurrency`, but `shouldStop` is consulted immediately before
 * each dispatch and never mid-flight. Once it answers `true`, no further item
 * is started; whatever is already in flight is drained (awaited to completion)
 * before this resolves. Carries no policy of its own — `src/extract/batch.ts`'s
 * `shouldStop` and `fn` close over the breaker's state, this just schedules.
 */
export async function mapWithConcurrencyUntil<T, R>(
  items: readonly T[],
  width: number,
  fn: (item: T, index: number) => Promise<R>,
  shouldStop: () => boolean,
): Promise<ConcurrencyUntilResult<R>> {
  const clamped = clampWidth(width, items.length);
  const results: (R | undefined)[] = new Array(items.length);

  if (clamped <= 1) {
    let i = 0;
    for (; i < items.length; i++) {
      if (shouldStop()) break;
      results[i] = await fn(items[i]!, i);
    }
    return { results, skippedIndices: rangeFrom(i, items.length) };
  }

  let cursor = 0;
  const workers = Array.from({ length: clamped }, async () => {
    for (;;) {
      if (shouldStop()) return;
      const i = cursor;
      if (i >= items.length) return;
      cursor += 1;
      results[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return { results, skippedIndices: rangeFrom(cursor, items.length) };
}
