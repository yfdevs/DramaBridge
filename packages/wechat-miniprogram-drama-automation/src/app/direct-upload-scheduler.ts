/** Keep queue order: never pull a matching account past another account's task. */
export function selectDirectUploadBatch<T extends { state: string; miniProgramId?: string; dramaName: string }>(tasks: T[]): T[] {
  const queued = tasks.filter(task => task.state === "queued");
  const first = queued[0];
  if (!first) return [];
  const second = queued[1];
  // Identical local material must not be transcoded/replaced by two workers.
  return first.miniProgramId && second?.miniProgramId === first.miniProgramId && second.dramaName !== first.dramaName
    ? [first, second] : [first];
}
