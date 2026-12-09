/** Only the managed file server may be used for application updates. */
export function preferredUpdateSource<T extends { source: { id: string } }>(results: T[]): T | undefined {
  return results.find(result => result.source.id === "file-server");
}
