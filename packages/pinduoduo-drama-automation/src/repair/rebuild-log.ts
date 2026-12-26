import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

const id = z.string().regex(/^[1-9]\d{0,24}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const checkpoint = z
  .object({
    uid: id,
    topic: id,
    title: z.string().min(1),
    count: z.number().int().positive(),
    batchKey: digest,
    folder: z
      .string()
      .regex(/^full-[a-zA-Z0-9_-]+$/)
      .optional(),
    manifest: digest.optional(),
    phase: z.enum([
      "downloading",
      "checking",
      "prepared",
      "deleting",
      "deleted",
      "uploading",
      "creating",
      "created",
      "binding",
      "publishing",
      "verifying",
      "done",
    ]),
    newTopic: id.optional(),
    creationCheck: z.object({ startedAt: z.number(), emptyAt: z.number() }).optional(),
    creationRetried: z.boolean().optional(),
    publishedIds: z.array(id),
    pendingCount: z.number().int().min(1).max(50).optional(),
    pendingIds: z.array(id).min(1).max(50).optional(),
    bindingIntent: z.object({ order: z.array(id).min(1), cover: z.string().min(1), at: z.number() }).optional(),
    updatedAt: z.number(),
  })
  .refine((row) => {
    if (
      row.count > 100000 ||
      row.newTopic === row.topic ||
      row.publishedIds.length + (row.pendingCount ?? 0) > row.count ||
      new Set(row.publishedIds).size !== row.publishedIds.length
    )
      return false;
    if (!["downloading", "checking"].includes(row.phase) && (!row.folder || !row.manifest))
      return false;
    if ((row.phase === "publishing") !== !!row.pendingCount) return false;
    if (row.bindingIntent && (row.phase !== "publishing" || !row.pendingIds?.length)) return false;
    if (
      row.pendingIds &&
      (row.pendingIds.length !== row.pendingCount ||
        new Set([...row.publishedIds, ...row.pendingIds]).size !==
          row.publishedIds.length + row.pendingIds.length)
    )
      return false;
    if (
      (row.publishedIds.length ||
        ["created", "binding", "publishing", "verifying", "done"].includes(row.phase)) &&
      !row.newTopic
    )
      return false;
    return row.phase !== "done" || row.publishedIds.length === row.count;
  }, "重建记录不一致，禁止继续提交");
export type RebuildState = z.infer<typeof checkpoint>;

export function startedDeletion(row?: Pick<RebuildState, "phase">) {
  return !!row && !["downloading", "checking", "prepared"].includes(row.phase);
}

export function rebuildProgress(row: RebuildState) {
  const { phase, newTopic, count, updatedAt, publishedIds, pendingCount } = row;
  return {
    phase,
    newTopic,
    count,
    updatedAt,
    published: publishedIds.length,
    ...(row.creationCheck ? { checkingCreation: true } : {}),
    pendingCount,
    ...(row.pendingIds?.length ? { awaitingBinding: row.pendingIds.length } : {}),
  };
}

// Transaction journal under the original repair task. Intent is flushed before
// each destructive or non-idempotent request and replaced by its confirmed result.
const file = (dir: string) => join(dir, "rebuild.jsonl");
export async function readRebuild(dir: string): Promise<RebuildState | undefined> {
  const lines = await readFile(file(dir), "utf8").catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (lines === undefined) return;
  const entries = lines.trimEnd().split("\n");
  const last = entries[entries.length - 1];
  if (!last) throw Error("重建记录为空，请先核对平台结果");
  return checkpoint.parse(JSON.parse(last));
}
export async function saveRebuild(dir: string, row: RebuildState) {
  const checked = checkpoint.parse({ ...row, updatedAt: Date.now() });
  await appendFile(file(dir), JSON.stringify(checked) + "\n", { flush: true });
  return checked;
}
