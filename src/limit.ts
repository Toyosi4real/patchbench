/**
 * Runs `fn` over the items, at most `limit` at a time. After a failure nothing new is started,
 * since each item may cost money, and the items already running are left to finish before it is reported.
 */
export async function forEachLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  const failures: unknown[] = [];
  const worker = async (): Promise<void> => {
    for (let item = queue.shift(); item !== undefined && !failures.length; item = queue.shift()) {
      try { await fn(item); } catch (error) { failures.push(error); }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failures.length) throw failures[0];
}
