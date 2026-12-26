import { basename } from "node:path";
import type { Page } from "playwright";
import { PINDUODUO_MCN_ORIGIN } from "../shared/constants.js";
import { videoDescription } from "../app/publish-videos.js";
import { agreements, audit, editTopic, readNamedTopic, type Topic } from "./episode-api.js";
import { boundWorkNumber } from "./episode-number.js";
import type { WorkPage } from "./episode-works.js";
import type { RebuildState } from "./rebuild-log.js";
import type { StagedDrama } from "./rebuild-media.js";
import { awaitingTopicSync, verifyCreatedEpisodes } from "./rebuild-publish.js";

type Work = WorkPage["feeds"][number];

// Receipt order is not episode order. Only exact pending IDs with unambiguous
// native names matching the staged files may fill the missing suffix.
export function pendingBindingOrder(detail: Topic, state: RebuildState, stage: StagedDrama, works: Work[]) {
  if (!awaitingTopicSync(detail, state)) throw Error("新剧绑定前缀或待绑定回执发生变化");
  const first = state.publishedIds.length;
  for (let n = 0; n < first; n++) {
    if (detail.feed_list[n]?.desc?.trim() !== videoDescription(basename(stage.files[n]!.file)))
      throw Error("已绑定的原有集序或作品名称发生变化，停止自动绑定");
  }
  const count = first + state.pendingIds!.length;
  const byId = new Map(works.map(work => [work.feedId, work]));
  const positions = new Map<number, string>();
  for (const feedId of state.pendingIds!) {
    const existing = detail.feed_list.find(feed => feed.feed_id === feedId);
    const work = byId.get(feedId);
    const position = boundWorkNumber(state.title, work?.desc?.trim() || existing?.desc, work?.title?.trim() || existing?.title);
    if (!position || position <= first || position > count || positions.has(position))
      throw Error("待绑定回执集号缺失、重复或超出本批范围，已暂停自动绑定");
    const expected = videoDescription(basename(stage.files[position - 1]!.file));
    if (![work?.desc, work?.title, existing?.desc, existing?.title].some(name => typeof name === "string" && name.trim() === expected))
      throw Error("待绑定作品名称与本版全集文件不一致");
    positions.set(position, feedId);
  }
  const order = [...state.publishedIds, ...Array.from({ length: count - first }, (_, n) => positions.get(first + n + 1)!)];
  if (order.some(id => !id) || new Set(order).size !== count)
    throw Error("已有绑定顺序与回执集号冲突，未覆盖现有视频");
  return order;
}

export async function recoverPendingBindings(args: {
  page: Page; uid: string; detail: Topic; state: RebuildState; stage: StagedDrama; works: Work[];
  verify: () => Promise<void>;
  intent: (value: NonNullable<RebuildState["bindingIntent"]>) => Promise<void>;
}) {
  const { page, uid, detail, state, stage, works, verify } = args;
  if (state.uid !== uid) throw Error("重建记录的达人与当前登录账号不一致，停止绑定");
  if (state.bindingIntent)
    return { note: "已有绑定请求结果待核对，后台只回读原请求，未重复提交。" };
  const order = pendingBindingOrder(detail, state, stage, works);
  const missing = order.filter(id => !detail.order.includes(id));
  const pages = new Map<string, WorkPage>();
  let reviewNote: string | undefined;
  for (const id of state.pendingIds!) {
    const work = works.find(row => row.feedId === id)!;
    if (!work) return { note: "尚未查到本批完整发布回执，后台继续核对作品列表。" };
    const result = await audit(page, uid, id, work.publishTime || state.updatedAt,
      { title: state.title, position: order.indexOf(id) + 1 }, pages);
    if (result.stage === "rejected") return {
      note: `第 ${order.indexOf(id) + 1} 集审核未通过，需修改后重新验收。${result.note}`,
      issues: [{ feedId: id, position: order.indexOf(id) + 1, topic: state.newTopic!, reason: result.note }],
    };
    if (result.stage !== "approved") reviewNote ??= `第 ${order.indexOf(id) + 1} 集审核中，暂不绑定。${result.note}`;
  }
  if (reviewNote) return { note: reviewNote };
  if (!detail.topic_cover) throw Error("新剧封面未取得，停止自动绑定");
  const manage = `${PINDUODUO_MCN_ORIGIN}/home/creator/shortplayManage?uid=${uid}`;
  if (page.url() !== manage) await page.goto(manage, { waitUntil: "load" });
  await verify();
  const fresh = await readNamedTopic(page, uid, state.newTopic!);
  if (JSON.stringify(fresh.order) !== JSON.stringify(detail.order) || fresh.topic_cover !== detail.topic_cover ||
      fresh.topic_title !== state.title || !awaitingTopicSync(fresh, state))
    throw Error("核对期间新剧封面或绑定顺序已变化，等待下一轮重新核对");
  const protocol = await agreements(page, uid);
  await verify();
  await args.intent({ order, cover: fresh.topic_cover, at: Date.now() });
  await editTopic(page, uid, fresh, order, protocol.version, protocol.ids);
  const checked = await readNamedTopic(page, uid, state.newTopic!);
  verifyCreatedEpisodes(checked, state, stage);
  return { detail: checked, note: `已自动绑定 ${missing.length} 集，并核对完整集序。` };
}
