import { createHash } from "node:crypto";
import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { z } from "zod";
import { appendEntries, episodeRecords, hash, task } from "./episode-journal.js";
import { readRebuild } from "./rebuild-log.js";

const media = /\.(?:mp4|mov|m4v|mkv|wmv|avi|webm|wav|mp3|m4a|aac|ogg|opus|flac|pcm|f32|jpg|jpeg|png|webp|bmp|gif)(?:\.[a-f\d-]+)?(?:\.(?:part|tmp))?$/i;
const request = z.object({ accountKey: hash, ...task, confirmed: z.boolean().optional(), revision: hash.optional() });
function within(root: string, path: string) {
  const rest = relative(root, path);
  return !!rest && rest !== ".." && !rest.startsWith(".." + sep) && !isAbsolute(rest);
}

async function cleanupPlan(root: string, raw: z.infer<typeof request>) {
  const base = await realpath(root);
  let dir = base;
  for (const part of [raw.accountKey, raw.uid, raw.topic]) {
    dir = join(dir, part);
    const info = await lstat(dir);
    if (!info.isDirectory() || info.isSymbolicLink() || !within(base, await realpath(dir)))
      throw Error("改剧目录包含链接或异常路径，未清理文件");
  }
  dir = resolve(dir);
  const journal = join(dir, "history.jsonl");
  const records = await episodeRecords(journal);
  if ([...records.values()].some(row => row.coverRepair && row.coverRepair.stage !== "saved"))
    throw Error("封面修复或保存结果尚未核对，不能清理素材");
  if (!records.size || [...records.values()].some(row => !["replaced", "rebuilt"].includes(row.stage)))
    throw Error("仅可清理全部替换完成或重建完成的剧，未完成和结果待核对的任务必须保留素材");
  const rebuild = await readRebuild(dir);
  if ((rebuild && rebuild.phase !== "done") || ([...records.values()].some(row => row.stage === "rebuilt") && rebuild?.phase !== "done"))
    throw Error("重建尚未核对完成，不能清理素材");
  const files: { path: string; bytes: number; mtime: number }[] = [];
  async function walk(folder: string) {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const file = join(folder, entry.name);
      const info = await lstat(file);
      if (info.isSymbolicLink()) throw Error("任务素材中包含链接，未清理文件，请先核对目录");
      if (!within(dir, await realpath(file))) throw Error("素材路径超出任务目录，未清理文件");
      if (info.isDirectory()) await walk(file);
      else if (info.isFile() && media.test(entry.name)) files.push({ path: relative(dir, file), bytes: info.size, mtime: info.mtimeMs });
    }
  }
  await walk(dir);
  files.sort((a, b) => a.path.localeCompare(b.path));
  const revision = createHash("sha256").update(JSON.stringify([[...records], rebuild, files])).digest("hex");
  return { dir, journal, records, files, revision, bytes: files.reduce((sum, file) => sum + file.bytes, 0) };
}

/** Only task-local media is removed. Journals, plans, receipts and shared downloads remain. */
export async function cleanupCompletedDrama(root: string, raw: unknown) {
  const input = request.parse(raw);
  const plan = await cleanupPlan(root, input);
  if (!input.confirmed) return {
    preview: true, title: [...plan.records.values()][0]!.title, revision: plan.revision,
    bytes: plan.bytes, count: plan.files.length, files: plan.files.slice(0, 200).map(({ path, bytes }) => ({ path, bytes })),
    omitted: Math.max(0, plan.files.length - 200),
    retained: "任务记录、修改方案、审核信息、原/新视频 ID、重建记录及共享网盘缓存",
  };
  if (!input.revision || input.revision !== plan.revision) throw Error("任务或素材已变化，请重新预览后确认清理");
  let bytes = 0, count = 0;
  const errors: string[] = [];
  for (const file of plan.files) {
    try {
      const path = join(plan.dir, file.path);
      // Recheck the real absolute target immediately before each literal unlink.
      if (!within(plan.dir, await realpath(path)) || await realpath(plan.dir) !== plan.dir)
        throw Error("目标目录已变化");
      const current = await lstat(path);
      if (!current.isFile() || current.isSymbolicLink() || current.size !== file.bytes || current.mtimeMs !== file.mtime)
        throw Error("素材已变化，已保留");
      await unlink(path);
      bytes += file.bytes;
      count++;
    } catch (error) { errors.push(`${file.path}：${error instanceof Error ? error.message : String(error)}`); }
  }
  const current = await episodeRecords(plan.journal);
  const cleanedAt = Date.now();
  await appendEntries(plan.journal, [...current.values()].map(row => ({
    ...row, cleanedAt: errors.length ? row.cleanedAt : cleanedAt,
    cleanedBytes: (row.cleanedBytes ?? 0) + bytes,
  })));
  return { preview: false, cleaned: !errors.length, count, bytes, remaining: plan.files.length - count, errors, cleanedAt: errors.length ? undefined : cleanedAt };
}
