import { join } from "node:path";
import { z } from "zod";
import type { Page } from "playwright";
import { acceptedVideo, episodePaths, episodeFileName } from "./episode-media.js";
import { expectedOrder } from "./episode-batch.js";
import { appendEntries, hash, id, position, type Entry } from "./episode-journal.js";
import { audit, replacementOrder, type Topic } from "./episode-api.js";
import {
  assertResolved,
  unresolvedWorks,
  type RepairDrama,
  type WorkPage,
} from "./episode-works.js";
import { copyVerified } from "./episode-reference.js";

export const bindingMember = z.strictObject({ feedId: id, newId: id, position });
export const numberCorrection = bindingMember.extend({ from: position, sha: hash });
type Member = z.infer<typeof bindingMember>;

function assertOriginal(d: Topic, records: Map<string, Entry>, row: Entry) {
  if (
    row.title !== d.topic_title ||
    row.auditStatus === 2 ||
    JSON.stringify(d.order) !== JSON.stringify(expectedOrder(row, records)) ||
    !row.newId ||
    d.order.includes(row.newId)
  ) {
    throw Error("原剧、审核状态或绑定顺序已变化，未更改回执");
  }
}

export function checkCorrections(
  d: RepairDrama,
  records: Map<string, Entry>,
  changes: z.infer<typeof numberCorrection>[],
) {
  assertResolved(d, unresolvedWorks(d, records.values()));
  if (
    d.duplicates.length ||
    new Set(changes.map((c) => c.feedId)).size !== changes.length ||
    new Set(changes.map((c) => c.newId)).size !== changes.length ||
    [...records.values()].some((r) =>
      ["sending", "pending_upload", "replacing", "rebuilt"].includes(r.stage),
    )
  )
    throw Error("存在重复作品或进行中的提交，不能变更集号");
  const positions = new Map([...records.values()].map((r) => [r.feedId, r.position]));
  const plan = changes.map((c) => {
    const row = records.get(c.feedId);
    const source = d.sources.find((s) => s.feedId === c.feedId);
    if (
      !row ||
      !source ||
      !source.reason ||
      row.unbound ||
      source.unbound ||
      !d.order.includes(c.feedId) ||
      c.position === c.from ||
      source.position !== c.position ||
      row.position !== c.from ||
      row.newId !== c.newId ||
      row.sha !== c.sha ||
      !["approved", "rejected"].includes(row.stage)
    ) {
      throw Error("原片名称、成片指纹或旧回执不符，未更正集号");
    }
    assertOriginal(d, records, row);
    positions.set(c.feedId, c.position);
    return { row, source, change: c };
  });
  if (
    new Set(positions.values()).size !== positions.size ||
    d.sources.some((s) => positions.has(s.feedId) && positions.get(s.feedId) !== s.position)
  )
    throw Error("请一起核对本剧全部错号，不能重复占用集号");
  return plan;
}

// This is a local, append-only correction. Do not submit anything to the
// platform, overwrite the old version or reuse a rejected file as a ready edit.
export async function correctEpisodeNumbers(
  page: Page,
  uid: string,
  dir: string,
  d: RepairDrama,
  auditStatus: number,
  records: Map<string, Entry>,
  changes: z.infer<typeof numberCorrection>[],
) {
  const plan = checkCorrections(d, records, changes);
  const pages = new Map<string, WorkPage>();
  const updated: Entry[] = [];
  const results = [];
  for (const { row, source, change } of plan) {
    const { feedId, position, from, sha, newId } = change;
    const old = await audit(
      page,
      uid,
      newId,
      row.time,
      { title: row.title, position: from },
      pages,
    );
    if (old.stage !== row.stage) throw Error("原补传作品状态变化，请重新核对");
    const folder = join(dir, feedId);
    const original = (await episodePaths(folder, row.title, from)).source;
    const rejected = row.stage === "rejected";
    const paths = await episodePaths(folder, row.title, position, rejected ? sha : undefined);
    await copyVerified(original, paths.source);
    const editPlan =
      (row.editPlan ? row.editPlan + "\n" : "") +
      "按" +
      (d.feed_list.find((f) => f.feed_id === feedId)?.matchedByAudio
        ? "同名母版与平台原片三段音轨比对结果"
        : "平台原作品名称") +
      "，将旧第" +
      from +
      "集更正为第" +
      position +
      "集。沿用原已验收成片，音画未重新剪辑。";
    if (!rejected) {
      const file = await acceptedVideo(folder, row.title, from, sha);
      if ((await copyVerified(file, paths.video)) !== sha) throw Error("验收版本已变化");
      const dest = join(folder, "已验收", sha);
      if ((await copyVerified(file, join(dest, episodeFileName(row.title, position)))) !== sha)
        throw Error("成片复制时发生变化，未更正");
    }
    const next: Entry = {
      ...row,
      position,
      desc: source.desc,
      order: d.order,
      count: d.count,
      auditStatus,
      stage: rejected ? "rejected" : "ready",
      newId: undefined,
      declaration: undefined,
      priorReceipt: {
        position: from,
        sha,
        newId,
        stage: rejected ? "rejected" : "approved",
        time: row.time,
      },
      allowRebuild: false,
      previewPlan: undefined,
      hold: undefined,
      editPlan: rejected ? undefined : editPlan,
      editPlanSha: rejected ? undefined : sha,
      note: rejected ? old.note : undefined,
      batchId: undefined,
      time: Date.now(),
    };
    updated.push(next);
    results.push({
      feedId,
      position,
      from,
      stage: next.stage,
      ...paths,
      sha,
      editPlan: next.editPlan,
    });
  }
  await appendEntries(join(dir, "history.jsonl"), updated);
  return { uid, topic: d.topic_id, title: d.topic_title, results };
}

export function bindingRows(d: Topic, records: Map<string, Entry>, members: Member[]) {
  if (
    new Set(members.map((m) => m.position)).size !== members.length ||
    new Set(members.map((m) => m.feedId)).size !== members.length ||
    new Set(members.map((m) => m.newId)).size !== members.length ||
    [...records.values()].some(
      (r) => r.stage !== "replaced" && !members.some((m) => m.feedId === r.feedId),
    )
  )
    throw Error("必须一次核对本剧全部待替换集，不能重号或漏集");
  return members.map(({ feedId, position, newId }) => {
    const row = records.get(feedId);
    if (
      !row ||
      row.position !== position ||
      !row.newId ||
      row.versionConflict ||
      row.newId !== newId ||
      !["accepted", "review", "approved"].includes(row.stage)
    )
      throw Error("第 " + position + " 集尚无可用补传回执");
    assertOriginal(d, records, row);
    return row;
  });
}

export function batchOrder(
  d: Topic,
  records: Map<string, Entry>,
  members: Member[],
  count: number,
) {
  const rows = bindingRows(d, records, members);
  // Replace only exact original IDs first. Insertions can then be validated
  // against both neighbours without shifting the index of another edit.
  let current = d;
  for (const ep of [...rows].sort(
    (a, b) => Number(!!a.unbound) - Number(!!b.unbound) || a.position - b.position,
  )) {
    if (ep.stage !== "approved" || !ep.newId) throw Error("本剧还有未通过复审的作品，整剧未替换");
    const order = replacementOrder(
      current,
      current.order,
      ep.position,
      ep.feedId,
      ep.newId,
      ep.unbound,
    );
    const feed_list = current.feed_list.slice();
    const at = order.indexOf(ep.newId);
    const item = {
      feed_id: ep.newId,
      desc: episodeFileName(ep.title, ep.position).slice(0, -4),
      status: 1,
      publish_time: ep.time,
    };
    feed_list.splice(at, ep.unbound ? 0 : 1, item);
    current = { ...current, feed_list, order, feeds_count: order.length };
  }
  if (current.order.length !== count || new Set(current.order).size !== count)
    throw Error("替换后集数与计划不符或视频 ID 重复，未提交");
  return current.order;
}

export async function reviewBindings(
  page: Page,
  uid: string,
  dir: string,
  rows: Entry[],
  records: Map<string, Entry>,
) {
  const pages = new Map<string, WorkPage>();
  const reviewed: Entry[] = [];
  for (const row of rows) {
    const result = await audit(
      page,
      uid,
      row.newId!,
      row.time,
      { title: row.title, position: row.position },
      pages,
    );
    reviewed.push({ ...row, ...result });
  }
  await appendEntries(join(dir, "history.jsonl"), reviewed);
  for (const entry of reviewed) records.set(entry.feedId, entry);
  return reviewed;
}
