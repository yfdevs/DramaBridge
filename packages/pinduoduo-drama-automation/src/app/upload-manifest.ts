import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { BrowserContext } from "playwright";
import { CONTENT_MANIFEST_PREFIX, type PinduoduoUploadCheckpoint } from "../storage/upload-checkpoint.js";
import { requestPinduoduoPageApi } from "../repair/page-api.js";

/** Re-downloading identical bytes must not change an upload checkpoint. */
export async function createPinduoduoUploadManifest(files: string[], batchSize: number, originalTimes: Record<string, number> = {}, signal?: AbortSignal) {
  const legacy = createHash("sha256"), content = createHash("sha256");
  content.update(JSON.stringify({ version: 2, batchSize, count: files.length }));
  for (const file of files) {
    signal?.throwIfAborted();
    const before = await stat(file), digest = createHash("sha256");
    for await (const chunk of createReadStream(file)) { signal?.throwIfAborted(); digest.update(chunk); }
    const after = await stat(file);
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) throw new Error(`素材校验期间文件变化：${basename(file)}`);
    const originalTime = originalTimes[file];
    legacy.update(JSON.stringify([basename(file), after.size, Number.isFinite(originalTime) ? originalTime : after.mtimeMs]));
    content.update(JSON.stringify([basename(file), after.size, digest.digest("hex")]));
  }
  return { manifest: CONTENT_MANIFEST_PREFIX + content.digest("hex"), legacyManifest: legacy.digest("hex") };
}

export function verifyPinduoduoPublishedPrefix(detail: unknown, topicId: string, title: string, files: string[], completedEpisodes: number) {
  if (!Number.isSafeInteger(completedEpisodes) || completedEpisodes < 1 || completedEpisodes >= files.length) throw new Error("已发布集数不符合续传条件");
  const data = detail as { topic_id?: unknown; topic_title?: unknown; feeds_count?: unknown; feed_list?: Array<{feed_id?: unknown; desc?: unknown}> };
  if (String(data?.topic_id) !== topicId || data?.topic_title !== title || !Array.isArray(data?.feed_list)) throw new Error("平台短剧身份不匹配，不能更新旧断点");
  if (data.feeds_count !== completedEpisodes || data.feed_list.length !== completedEpisodes) throw new Error(`平台已有剧集与断点不一致：断点应有${completedEpisodes}集，平台实际${data.feed_list.length}集；请先核对缺集或重复集`);
  for (let i = 0; i < completedEpisodes; i++) {
    const expected = basename(files[i]!, extname(files[i]!));
    if (data.feed_list[i]?.desc !== expected) throw new Error(`平台第${i + 1}集标题与素材不一致或为空，不能确认已发布前缀，请核对该集后重试`);
  }
  const videoIds = data.feed_list.map(feed => String(feed.feed_id));
  if (videoIds.some(id => !/^\d+$/.test(id)) || new Set(videoIds).size !== videoIds.length) throw new Error("平台视频ID缺失或重复，不能更新旧断点");
  return { topicId, videoIds, checkedAt: new Date().toISOString() };
}

/** Only used once for legacy time-based checkpoints; never publishes or removes videos. */
export async function reconcilePinduoduoLegacyCheckpoint(context: BrowserContext, uid: string, title: string, files: string[], batchSize: number, previous: PinduoduoUploadCheckpoint, signal?: AbortSignal) {
  const completed = previous.uploadedBatchCount ?? 0;
  if (!uid || !Number.isInteger(completed) || completed < 1 || completed * batchSize >= files.length || previous.pendingPublishBatch) throw new Error("旧断点不满足自动核对条件");
  const page = await context.newPage();
  try {
    await page.goto(`https://mcn.pinduoduo.com/home/creator/shortplayManage?uid=${encodeURIComponent(uid)}`, { waitUntil: "domcontentloaded", timeout: 60000 });
    await page.getByText("全部短剧", {exact:true}).waitFor({state:"visible",timeout:30000});
    let cursor: string | undefined; const matches: Array<{id:string; count:number}> = [], seen = new Set<string>();
    for (;;) {
      signal?.throwIfAborted();
      const response = await requestPinduoduoPageApi(page, "/mms/gaia/topic/list", {
        anchor_uid: uid,
        title,
        include_status: [0, 3, 1, 2],
        tab_type: 1,
        need_show_offline: false,
        wait_online: false,
        ...(cursor ? { page_context: cursor } : {}),
      });
      const body = response.body as {success?:boolean; result?:{has_more:boolean; topic_list:Array<{topic_id:string|number;title:string;plan_count:number;page_context?:string}>}};
      if (response.status !== 200 || body.success !== true || !Array.isArray(body.result?.topic_list)) throw new Error("平台短剧目录读取失败，未改变旧断点");
      const result=body.result!, fingerprint=result.topic_list.map(topic=>String(topic.topic_id)).join(",");
      if(seen.has(fingerprint))throw new Error("平台目录分页重复，未改变旧断点");seen.add(fingerprint);
      for(const topic of result.topic_list)if(topic.title===title)matches.push({id:String(topic.topic_id),count:topic.plan_count});
      if(!result.has_more)break;
      cursor=result.topic_list[result.topic_list.length-1]?.page_context;if(!cursor)throw new Error("平台目录缺少游标，未改变旧断点");
      await page.waitForTimeout(350);
    }
    if(matches.length!==1||matches[0]!.count!==files.length)throw new Error("平台没有唯一且总集数一致的对应短剧，不能更新旧断点");
    const response=await requestPinduoduoPageApi(page,"/mms/gaia/topic/query/detail",{topic_id:matches[0]!.id,anchor_uid:uid});
    const body=response.body as {success?:boolean;result?:unknown};if(response.status!==200||body.success!==true)throw new Error("平台剧详情读取失败，未改变旧断点");
    signal?.throwIfAborted();
    return verifyPinduoduoPublishedPrefix(body.result,matches[0]!.id,title,files,completed*batchSize);
  } finally {await page.close().catch(()=>undefined);}
}
