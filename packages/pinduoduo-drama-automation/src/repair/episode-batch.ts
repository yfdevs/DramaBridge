import { join } from "node:path";
import type { Page } from "playwright";
import type { z } from "zod";
import { splitPinduoduoVideoFiles } from "../app/approved-shortplay-cycle.js";
import { uploadDraftBatch, publishBatch, confirmDraftBatch } from "./episode-api.js";
import {
  appendEntries,
  checkBatch,
  episodeRecords,
  type Entry,
  type batchMember,
} from "./episode-journal.js";
import { acceptedVideo, digest, episodeFileName } from "./episode-media.js";
import { assertResolved, searchWorks, unresolvedWorks, type RepairDrama } from "./episode-works.js";

type Member = z.infer<typeof batchMember>;

export function expectedOrder(row: Entry, records: Map<string, Entry>) {
  const order = row.order.slice();
  const previous = [...records.values()]
    .filter((ep) => ep.stage === "replaced" && ep.newId)
    .sort((a, b) => (a.updatedAt ?? a.time) - (b.updatedAt ?? b.time));
  for (const ep of previous) {
    if (order.includes(ep.newId!)) continue;
    const index = order.indexOf(ep.feedId);
    if (index >= 0) order[index] = ep.newId!;
    else if (ep.unbound && ep.insertedAt !== undefined) order.splice(ep.insertedAt, 0, ep.newId!);
  }
  return order;
}

export function verifyBatch(drama: RepairDrama, records: Map<string, Entry>, batch: Member[]) {
  const rows = checkBatch(records, batch);
  assertResolved(drama, unresolvedWorks(drama, records.values()));
  const newIds = new Set([...records.values()].map((ep) => ep.newId));
  const missing = drama.sources.filter(
    (ep) => ep.reason && !records.has(ep.feedId) && !newIds.has(ep.feedId),
  );
  if (missing.length)
    throw Error(
      "还有第 " +
        missing.map((ep) => ep.position).join("、") +
        " 集未加入任务，请重新领取本剧后再补传",
    );
  for (const row of rows) {
    const live = drama.sources.find((ep) => ep.feedId === row.feedId);
    if (
      row.title !== drama.topic_title ||
      !live ||
      live.position !== row.position ||
      live.unbound !== !!row.unbound ||
      JSON.stringify(expectedOrder(row, records)) !== JSON.stringify(drama.order)
    )
      throw Error("第 " + row.position + " 集的名称、视频 ID 或剧目绑定已变化，整剧暂停补传");
  }
  return rows;
}

export async function uploadDramaBatch(options: {
  dir: string;
  journal: string;
  uid: string;
  batch: Member[];
  drama: RepairDrama;
  log?: (event: string, data: Record<string, unknown>) => void;
  timeoutMs: number;
  readLive: () => Promise<RepairDrama>;
  verifyAccount: () => Promise<void>;
  openPage: () => Promise<Page>;
  retain: (page?: Page) => void;
}) {
  const { dir, uid, journal, batch, drama, verifyAccount, retain } = options;
  const rows = verifyBatch(drama, await episodeRecords(journal), batch);
  const files: string[] = [];
  // Complete the full preflight before opening even the first upload page.
  for (const row of rows) {
    try {
      files.push(await acceptedVideo(join(dir, row.feedId), row.title, row.position, row.sha!));
    } catch (error) {
      throw Error("第 " + row.position + " 集验收副本缺失或已变更，请重新验收，整剧未上传", {
        cause: error,
      });
    }
  }
  await verifyAccount();
  checkBatch(await episodeRecords(journal), batch);
  const pages: { page: Page; files: string[]; declarations: number[]; members: Member[] }[] = [];
  let offset = 0;
  // The site supports 50 files per page. Finish every draft before any page can publish.
  for (const group of splitPinduoduoVideoFiles(files)) {
    const members = batch.slice(offset, offset + group.length);
    const declarations = members.map((ep) => ep.declaration);
    const page = await options.openPage();
    retain(page);
    options.log?.("开始上传草稿", { positions: members.map(ep => ep.position) });
    await uploadDraftBatch(page, uid, group, declarations, options.timeoutMs);
    options.log?.("草稿上传完成", { count: members.length });
    pages.push({ page, members, files: group, declarations });
    offset += group.length;
  }
  await verifyAccount();
  const current = await options.readLive();
  verifyBatch(current, await episodeRecords(journal), batch);
  for (const [i, file] of files.entries())
    if ((await digest(file)) !== rows[i]!.sha) throw Error("上传期间成片已变更，未发布");
  for (const draft of pages) {
    retain(draft.page);
    await confirmDraftBatch(draft.page, uid, draft.files, draft.declarations);
  }
  const results: Entry[] = [];
  for (const draft of pages) {
    retain(draft.page);
    if (pages.length > 1) await draft.page.bringToFront();
    const pending = batch.slice(results.length);
    const pageRows = rows.slice(results.length, results.length + draft.members.length);
    let time = Date.now();
    await publishBatch(
      draft.page,
      uid,
      draft.files,
      draft.declarations,
      async () => {
        checkBatch(await episodeRecords(journal), pending);
        options.log?.("准备发布补传作品", { positions: pageRows.map(ep => ep.position) });
        time = Date.now();
        await appendEntries(
          journal,
          pageRows.map((row) => ({ ...row, stage: "sending", time })),
        );
      },
      async (ids) => {
        const latest = await episodeRecords(journal);
        const used = new Set([
          ...current.order,
          ...latest.keys(),
          ...[...latest.values()].map((r) => r.newId),
        ]);
        if (
          ids.length !== pageRows.length ||
          new Set(ids).size !== ids.length ||
          ids.some((id) => used.has(id))
        )
          throw Error("发布回执缺失或重复，需对账");
        const accepted = pageRows.map((row, i) => ({
          ...row,
          time,
          newId: ids[i]!,
          stage: "accepted" as const,
          note: undefined,
        }));
        await appendEntries(journal, accepted);
        for (const row of accepted) options.log?.("发布回执已保存", row);
        results.push(...accepted);
      },
    );
    retain();
  }
  return { stage: "accepted", results };
}

// A multi-file publish receipt identifies the set of works, but its array
// order is not guaranteed to follow the upload cards. Only reassign IDs inside
// one submitted page. Never borrow a similarly named work from another upload.
type PublishedWork = {
  feedId: string;
  desc?: string | null;
  title?: string | null;
  publishTime?: number | null;
};

function pendingReceipts(records: Map<string, Entry>, time: number) {
  return [...records.values()].filter(
    (row) =>
      row.time === time &&
      row.stage === "accepted" &&
      (!row.newId || row.matchedReceipt !== row.newId),
  );
}

export function matchReturnedBatch(
  records: Map<string, Entry>,
  time: number,
  works: PublishedWork[],
) {
  const group = pendingReceipts(records, time);
  if (group.length < 2) return [];
  const ids = new Set(group.map((row) => row.newId));
  const blocked = new Set<string>();
  for (const row of records.values()) {
    blocked.add(row.feedId);
    for (const id of row.order) blocked.add(id);
    if (row.priorReceipt) blocked.add(row.priorReceipt.newId);
    if (row.newId && !group.includes(row)) blocked.add(row.newId);
  }
  if (
    ids.size !== group.length ||
    group.some((row) => !row.newId || blocked.has(row.newId) || row.title !== group[0]!.title)
  )
    throw Error("补传回执重复或与原片冲突，保留原记录");
  const candidates = works.filter((work) => ids.has(work.feedId));
  if (
    candidates.length !== group.length ||
    new Set(candidates.map((w) => w.feedId)).size !== ids.size
  )
    throw Error("作品管理尚未找到本批全部回执，请稍后再核对，禁止重复发布");
  const matched = new Set<string>();
  return group.map((row) => {
    const expected = episodeFileName(row.title, row.position).slice(0, -4);
    const matches = candidates.filter((work) => {
      const name = work.desc?.trim() || work.title?.trim();
      return (
        name === expected &&
        (!work.title?.trim() || work.title.trim() === expected) &&
        !!work.publishTime &&
        work.publishTime >= time - 30_000 &&
        work.publishTime <= time + 120_000
      );
    });
    const work = matches[0];
    if (!work || matches.length !== 1 || matched.has(work.feedId))
      throw Error("第 " + row.position + " 集的回执、标题或发布时间不一致，未重排本批");
    matched.add(work.feedId);
    return {
      ...row,
      newId: work.feedId,
      matchedReceipt: work.feedId,
      note: undefined,
    };
  });
}

export async function alignBatchReceipts(
  page: Page,
  uid: string,
  journal: string,
  records: Map<string, Entry>,
  selected: Entry[],
) {
  const times = [
    ...new Set(selected.filter((e) => e.stage === "accepted").map((e) => e.time)),
  ].filter((time) => pendingReceipts(records, time).length > 1);
  if (!times.length) return selected;
  const works = await searchWorks(page, uid, selected[0]!.title, 0);
  const aligned = times.flatMap((time) => matchReturnedBatch(records, time, works));
  const latest = await episodeRecords(journal);
  for (const row of aligned) {
    const old = records.get(row.feedId);
    const current = latest.get(row.feedId);
    if (
      !old ||
      !current ||
      current.stage !== "accepted" ||
      current.newId !== old.newId ||
      current.updatedAt !== old.updatedAt ||
      current.position !== old.position ||
      current.time !== old.time ||
      current.sha !== old.sha
    )
      throw Error("核对期间补传回执已更新，请刷新后重试");
  }
  await appendEntries(journal, aligned);
  for (const row of aligned) records.set(row.feedId, row);
  return selected.map((row) => records.get(row.feedId)!);
}

// A crash can happen after the site accepts a request but before the journal
// receives its IDs. Only a unique, complete set of *new* works can close that gap.
export function matchPublishedBatch(
  records: Map<string, Entry>,
  time: number,
  works: PublishedWork[],
) {
  const pending = [...records.values()].filter((ep) => ep.stage === "sending" && ep.time === time);
  if (!pending.length) throw Error("没有需要核对的补传回执");
  const known = new Set([...records.values()].flatMap((ep) => [ep.feedId, ep.newId, ...ep.order]));
  const receipts = new Set<string>();
  const accepted: Entry[] = [];
  for (const row of pending) {
    const name = episodeFileName(row.title, row.position).slice(0, -4);
    const candidates = works.filter(
      (work) =>
        !known.has(work.feedId) &&
        (work.desc?.trim() || work.title?.trim()) === name &&
        work.publishTime &&
        work.publishTime >= time - 30_000 &&
        work.publishTime <= time + 120_000,
    );
    const match = candidates[0];
    if (candidates.length !== 1 || !match || receipts.has(match.feedId))
      throw Error(
        "无法按作品名和提交时间唯一核对第 " + row.position + " 集，保留整批待核状态，禁止重复补传",
      );
    receipts.add(match.feedId);
    accepted.push({
      ...row,
      newId: match.feedId,
      stage: "accepted",
      note: "已通过作品管理核对发布记录",
    });
  }
  return accepted;
}

export async function reconcileBatch(page: Page, uid: string, journal: string, time: number) {
  const records = await episodeRecords(journal);
  const first = [...records.values()].find((ep) => ep.stage === "sending" && ep.time === time);
  if (!first) throw Error("没有需要核对的补传回执");
  const works = await searchWorks(page, uid, first.title, 0);
  const accepted = matchPublishedBatch(await episodeRecords(journal), time, works);
  await appendEntries(journal, accepted);
  return { stage: "accepted", count: accepted.length };
}
