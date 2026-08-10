import { describe, expect, it } from 'vitest';
import { mapWithConcurrency, mapWithConcurrencyUntil } from './concurrency.ts';

/** AMT-65 / BL-P5 — the helper `src/extract/batch.ts` and `src/corpus/fetch.ts` fan out through. */

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('mapWithConcurrency', () => {
  it('returns results in input order even when later items finish first', async () => {
    const items = [30, 20, 10, 0];
    const results = await mapWithConcurrency(items, 4, async (ms, index) => {
      await delay(ms);
      return index;
    });
    expect(results).toEqual([0, 1, 2, 3]);
  });

  it('is a plain sequential loop at width 1 — never more than one call in flight, in input order', async () => {
    let active = 0;
    let maxActive = 0;
    const items = [1, 2, 3, 4, 5];
    const order: number[] = [];
    await mapWithConcurrency(items, 1, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(item);
      await delay(1);
      active -= 1;
      return item;
    });
    expect(maxActive).toBe(1);
    expect(order).toEqual(items);
  });

  it('never runs more than `width` calls concurrently, and actually reaches it', async () => {
    const items = Array.from({ length: 12 }, (_, i) => i);
    let active = 0;
    let maxActive = 0;
    await mapWithConcurrency(items, 3, async (item) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await delay(5);
      active -= 1;
      return item;
    });
    expect(maxActive).toBeLessThanOrEqual(3);
    expect(maxActive).toBeGreaterThan(1);
  });

  it.each([0, -1, -100])('clamps a non-positive width (%i) up to 1', async (width) => {
    const results = await mapWithConcurrency([1, 2, 3], width, async (n) => n * 2);
    expect(results).toEqual([2, 4, 6]);
  });

  it('clamps a width above the item count down to the item count', async () => {
    let active = 0;
    let maxActive = 0;
    const results = await mapWithConcurrency([1, 2], 50, async (n) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await delay(5);
      active -= 1;
      return n;
    });
    expect(results).toEqual([1, 2]);
    expect(maxActive).toBeLessThanOrEqual(2);
  });

  it('returns an empty array for empty input without calling fn', async () => {
    let calls = 0;
    const results = await mapWithConcurrency([], 4, async () => {
      calls += 1;
      return calls;
    });
    expect(results).toEqual([]);
    expect(calls).toBe(0);
  });

  it('propagates a rejection from fn', async () => {
    await expect(
      mapWithConcurrency([1, 2, 3], 2, async (n) => {
        if (n === 2) throw new Error('boom');
        return n;
      }),
    ).rejects.toThrow('boom');
  });
});

describe('mapWithConcurrencyUntil', () => {
  it('dispatches nothing once shouldStop is already true, and skips every item', async () => {
    const { results, skippedIndices } = await mapWithConcurrencyUntil(
      [1, 2, 3],
      2,
      async (n) => n,
      () => true,
    );
    expect(results).toEqual([undefined, undefined, undefined]);
    expect(skippedIndices).toEqual([0, 1, 2]);
  });

  it('stops dispatching new work once shouldStop flips, but drains what is already in flight', async () => {
    let stop = false;
    const started: number[] = [];
    const { results, skippedIndices } = await mapWithConcurrencyUntil(
      [0, 1, 2, 3, 4],
      2,
      async (n, index) => {
        started.push(index);
        if (index === 1) stop = true; // flips mid-flight, not before this dispatch
        await delay(5);
        return n * 10;
      },
      () => stop,
    );

    // Indices 0 and 1 were already dispatched (in flight) the moment `stop`
    // flipped, so both complete and carry a result — the trip only blocks the
    // *next* dispatch, never work already under way.
    expect(results[0]).toBe(0);
    expect(results[1]).toBe(10);
    expect(skippedIndices).toEqual([2, 3, 4]);
    expect(started).toEqual([0, 1]);
  });

  it('at width 1, skipped is exactly the untouched suffix in input order', async () => {
    let stop = false;
    const { results, skippedIndices } = await mapWithConcurrencyUntil(
      [0, 1, 2, 3],
      1,
      async (n, index) => {
        if (index === 1) stop = true;
        return n;
      },
      () => stop,
    );
    expect(results[0]).toBe(0);
    expect(results[1]).toBe(1);
    expect(skippedIndices).toEqual([2, 3]);
  });

  it('returns no skipped indices when shouldStop never trips', async () => {
    const { results, skippedIndices } = await mapWithConcurrencyUntil(
      [1, 2, 3],
      2,
      async (n) => n * 2,
      () => false,
    );
    expect(results).toEqual([2, 4, 6]);
    expect(skippedIndices).toEqual([]);
  });
});
