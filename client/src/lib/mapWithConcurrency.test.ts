import { describe, expect, it } from "vitest";
import { mapWithConcurrency } from "./mapWithConcurrency";

const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

describe("mapWithConcurrency", () => {
  it("returns results in input order, not the order they finished", async () => {
    // Deliberately inverted delays: the last item finishes first.
    const items = [40, 30, 20, 10, 0];
    const out = await mapWithConcurrency(items, 4, async ms => { await tick(ms); return ms; });
    expect(out).toEqual(items);
  });

  it("gives the same answer at every concurrency", async () => {
    const items = Array.from({ length: 16 }, (_, i) => i);
    const run = (limit: number) => mapWithConcurrency(items, limit, async i => { await tick(i % 5); return i * 2; });
    const [one, four, many] = await Promise.all([run(1), run(4), run(99)]);
    expect(four).toEqual(one);
    expect(many).toEqual(one);
  });

  it("never exceeds the cap", async () => {
    let inFlight = 0, peak = 0;
    await mapWithConcurrency(Array.from({ length: 20 }, (_, i) => i), 4, async () => {
      inFlight++; peak = Math.max(peak, inFlight);
      await tick(2);
      inFlight--;
      return null;
    });
    expect(peak).toBe(4);
  });

  it("runs serially at a cap of 1", async () => {
    let inFlight = 0, peak = 0;
    await mapWithConcurrency([1, 2, 3, 4], 1, async () => {
      inFlight++; peak = Math.max(peak, inFlight);
      await tick(1);
      inFlight--;
      return null;
    });
    expect(peak).toBe(1);
  });

  it("visits every item exactly once", async () => {
    const seen: number[] = [];
    await mapWithConcurrency(Array.from({ length: 13 }, (_, i) => i), 4, async i => { await tick(i % 3); seen.push(i); return i; });
    expect(seen.slice().sort((a, b) => a - b)).toEqual(Array.from({ length: 13 }, (_, i) => i));
  });

  it("handles an empty list and a nonsense cap", async () => {
    expect(await mapWithConcurrency([], 4, async () => 1)).toEqual([]);
    expect(await mapWithConcurrency([1, 2], 0, async n => n)).toEqual([1, 2]);
    expect(await mapWithConcurrency([1, 2], -3, async n => n)).toEqual([1, 2]);
  });

  // The callers catch their own failures and resolve to null. This documents
  // why they have to: a rejection takes the whole batch down.
  it("fails the batch if fn rejects, which is why callers catch instead", async () => {
    await expect(mapWithConcurrency([1, 2, 3], 2, async n => {
      if (n === 2) throw new Error("boom");
      return n;
    })).rejects.toThrow("boom");
  });
});
