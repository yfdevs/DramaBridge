export const platformConcurrency = 3;

// Bound outstanding IPC calls and take the next account as soon as a slot is free.
export async function runCollectionBatch<T>(accounts: T[], run: (account: T) => Promise<void>) {
  const pending = accounts.values();
  async function worker() {
    for (let next = pending.next(); !next.done; next = pending.next()) await run(next.value);
  }
  await Promise.all(Array.from({ length: Math.min(platformConcurrency, accounts.length) }, worker));
}
