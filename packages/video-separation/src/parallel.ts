// Always drain active jobs before cleanup. Preserve input order for concat and hashes.
export async function parallelMap<T, R>(items: T[], limit: number, run: (item: T, index: number) => Promise<R>) {
  const result = new Array<R>(items.length);
  let next = 0;
  const jobs = Array.from({ length: Math.min(limit, items.length) }, async () => {
    try {
      while (next < items.length) {
        const index = next++;
        result[index] = await run(items[index], index);
      }
    } catch (error) {
      next = items.length;
      throw error;
    }
  });
  const failed = (await Promise.allSettled(jobs)).find(job => job.status === "rejected");
  if (failed) throw failed.reason;
  return result;
}
