/**
 * Runs `fn` over `items` with at most `limit` in flight at once, and returns
 * the results in INPUT order, not completion order.
 *
 * Input order is the whole point. Live Scoring's first load issues one request
 * per game, and the callers merge the results afterwards; if this returned them
 * as they landed, the merged output would depend on which response happened to
 * come back first -- the kicker-event array would reorder, and object keys would
 * be inserted in a different sequence. Returning them ordered makes a batch of
 * four indistinguishable from one at a time, so concurrency cannot change what
 * Live Scoring shows.
 *
 * `fn` must handle its own failures and resolve (typically to null) rather than
 * reject: one rejection here fails the whole batch, which is exactly the
 * all-or-nothing behaviour the callers are trying to get away from.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  if (items.length === 0) return results;
  let next = 0;
  const workerCount = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      for (;;) {
        const index = next++;
        if (index >= items.length) return;
        results[index] = await fn(items[index], index);
      }
    }),
  );
  return results;
}
