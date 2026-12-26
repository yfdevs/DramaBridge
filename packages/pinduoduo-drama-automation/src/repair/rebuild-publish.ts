import type { Page } from "playwright";
import { PinduoduoBindingPending } from "../shared/binding-pending.js";
import { PinduoduoSubmissionRejected } from "../shared/submission.js";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  applyPinduoduoDeclarations,
  bindAllUploadedVideosToDrama,
  createDramaAndBindAllUploadedVideos,
  firstVideoCardLocator,
  splitPinduoduoVideoFiles,
} from "../app/approved-shortplay-cycle.js";
import { preparePinduoduoResolutionRepair } from "../app/video-resolution-repair.js";
import { videoDescription } from "../app/publish-videos.js";
import { PINDUODUO_MCN_ORIGIN as origin } from "../shared/constants.js";
import {
  confirmDraftBatch,
  exactTopics,
  publishBatch,
  readNamedTopic,
  uploadDraftBatch,
  type Topic,
} from "./episode-api.js";
import type { RebuildState } from "./rebuild-log.js";
import { verifyRebuildFile, type StagedDrama } from "./rebuild-media.js";

export type RebuildRun = {
  page: Page;
  timeoutMs: number;
  signal?: AbortSignal;
  openPage: () => Promise<Page>;
  retain: (page?: Page) => void;
  checkCurrent: () => Promise<void>;
  stage: StagedDrama;
  state: () => RebuildState;
  save: (change: Partial<RebuildState>) => Promise<void>;
};

export function verifyCreatedEpisodes(detail: Topic, state: RebuildState, stage: StagedDrama) {
  const count = state.publishedIds.length + (state.pendingCount ?? 0);
  if (
    detail.topic_id !== state.newTopic ||
    detail.topic_id === state.topic ||
    detail.topic_title !== state.title ||
    count > state.count ||
    detail.feeds_count !== count ||
    detail.feed_list.length !== count ||
    detail.order.length !== count ||
    new Set(detail.order).size !== count
  )
    throw Error("新剧 ID、剧名或平台集数与重建记录不符，请核对平台结果");
  // The publish API may shuffle IDs within a page. Only the new topic's
  // numbered cards establish the order. Previously verified IDs stay fixed.
  const pending = state.pendingIds && new Set(state.pendingIds);
  if (
    pending &&
    (pending.size !== state.pendingCount ||
      detail.order.slice(state.publishedIds.length).some((id) => !pending.has(id)))
  )
    throw Error("新剧本批视频 ID 与发布回执不一致，禁止重复发布");
  for (const [index, feed] of detail.feed_list.entries()) {
    if (
      feed.feed_id !== detail.order[index] ||
      (index < state.publishedIds.length && feed.feed_id !== state.publishedIds[index]) ||
      feed.desc?.trim() !== videoDescription(basename(stage.files[index]!.file))
    )
      throw Error("新剧第 " + (index + 1) + " 集的作品名称或视频 ID 不匹配，禁止重复发布");
  }
  return detail.order;
}

// Newly published videos can appear in the works list minutes before the topic.
// A partial set only permits another read, never a new publish or checkpoint.
export function awaitingTopicSync(detail: Topic, state: RebuildState) {
  const { pendingIds, publishedIds } = state;
  if (
    !pendingIds?.length ||
    pendingIds.length !== state.pendingCount ||
    detail.topic_id !== state.newTopic ||
    detail.topic_id === state.topic ||
    detail.topic_title !== state.title
  )
    return false;
  const expected = publishedIds.length + pendingIds.length;
  const pending = new Set(pendingIds);
  return (
    expected <= state.count &&
    detail.feeds_count <= expected &&
    detail.order.length <= expected &&
    (detail.feeds_count < expected || detail.order.length < expected) &&
    publishedIds.every((id, i) => detail.order[i] === id) &&
    detail.order.slice(publishedIds.length).every((id) => pending.has(id))
  );
}

async function readPublished(run: RebuildRun) {
  const state = run.state();
  const { uid, newTopic } = state;
  if (!newTopic) throw Error("缺少新剧 ID，禁止继续发布");
  // Publication can take minutes; receipt synchronization must yield to other
  // dramas instead of occupying the worker for the upload timeout (up to hours).
  const deadline = Date.now() + Math.min(run.timeoutMs, 15_000);
  let failures = 0;
  for (let interval = 2000; ; interval = Math.min(30000, interval * 2)) {
    run.signal?.throwIfAborted();
    let detail: Topic;
    try {
      detail = await readNamedTopic(run.page, uid, newTopic);
      if (!awaitingTopicSync(detail, state)) return verifyCreatedEpisodes(detail, state, run.stage);
    } catch (error) {
      if (++failures >= 5 || Date.now() >= deadline) throw error;
      await delay(2000, undefined, { signal: run.signal });
      continue;
    }
    failures = 0;
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      throw new PinduoduoBindingPending(
        `已收到本批 ${state.pendingCount} 集发布回执，新剧暂显示 ${detail.order.length} 集。请稍后重试核对，已发布的视频不会重复提交`,
      );
    await delay(Math.min(interval, remaining), undefined, { signal: run.signal });
  }
}

export async function verifyCatalogAfterDelete(page: Page, state: RebuildState) {
  for (let attempt = 0; ; attempt++) {
    const found = await exactTopics(page, state.uid, state.title, !!state.creationRetried && !state.newTopic);
    if (state.newTopic ? found.size === 1 && found.has(state.newTopic) : found.size === 0) return;
    // The catalog may lag a successful create or delete. Only re-read the
    // list in that case, never retry the destructive request.
    if (
      attempt < 4 &&
      ((!found.size && state.newTopic) ||
        (found.size === 1 && found.has(state.topic) && state.phase === "deleting"))
    ) {
      await delay(2000);
      continue;
    }
    if (found.has(state.topic)) throw Error("平台仍有原剧，删除结果待核对，禁止重删或创建");
    throw Error("重建时发现同名剧或新剧 ID 已变化，已停止创建和绑定");
  }
}

// The site creates a topic before the first publish. Intercept the real form
// request so that a wrong creator/title and a second submission cannot reach it.
async function createNewTopic(page: Page, run: RebuildRun) {
  const { uid, title, topic } = run.state();
  let sentAt = 0,
    active = true;
  await page.route(
    (url) => url.origin === origin && url.pathname === "/mms/gaia/topic/short_play/create",
    async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      if (!active || sentAt) return route.abort();
      try {
        const body = route.request().postDataJSON();
        if (
          !body ||
          body.title !== title ||
          String(body.anchor_uid ?? body.uid) !== uid ||
          (body.uid !== undefined && String(body.uid) !== uid) ||
          body.topic_id ||
          body.topicId
        )
          throw Error("创建短剧请求不匹配");
        sentAt = Date.now();
        await run.checkCurrent();
        await verifyCatalogAfterDelete(run.page, run.state());
        await run.save({ phase: "creating" });
        if (!active) return route.abort();
        await route.fallback();
      } catch {
        await route.abort().catch(() => undefined);
      }
    },
  );
  try {
    const newTopic = await createDramaAndBindAllUploadedVideos(
      page,
      firstVideoCardLocator(page),
      title,
      run.stage.cover,
      undefined,
      async (id) => {
        if (!sentAt || id === topic || run.state().phase !== "creating")
          throw Error("创建回执与原剧或任务状态冲突，禁止发布");
        await run.save({ phase: "created", newTopic: id });
      },
    );
    if (!sentAt || newTopic !== run.state().newTopic) throw Error("未确认新剧 ID，禁止发布");
  } catch (error) {
    if (
      error instanceof PinduoduoSubmissionRejected &&
      run.state().phase === "creating" &&
      !run.state().newTopic
    ) {
      await verifyCatalogAfterDelete(run.page, run.state());
      await run.save({ phase: "deleted" });
    }
    throw error;
  } finally {
    active = false;
    if (sentAt) await delay(Math.max(0, 10050 - (Date.now() - sentAt)));
  }
}

async function bindExisting(page: Page, title: string) {
  const deadline = Date.now() + 300000;
  do {
    if (await bindAllUploadedVideosToDrama(page, firstVideoCardLocator(page), title)) return;
    await page.waitForTimeout(5000);
  } while (Date.now() < deadline);
  throw Error("找不到刚创建的新剧，未重复创建，请核对平台关联结果");
}

export async function publishRebuiltDrama(run: RebuildRun) {
  const { stage, save, state, retain } = run;
  const { uid, title } = state();
  if (stage.files.length !== state().count)
    throw Error("待上传全集数量与原剧计划集数不一致，已暂停重建");
  if (state().phase === "creating" && !state().newTopic)
    throw Error("平台创建结果待核对，禁止自动重复建剧");
  if (state().newTopic) {
    // Lost receipts can only be reconstructed from the exact new topic, in
    // sequence, with every previously acknowledged ID and every title verified.
    const ids = await readPublished(run);
    await save({
      phase: "verifying",
      publishedIds: ids,
      pendingCount: undefined,
      pendingIds: undefined,
      bindingIntent: undefined,
    });
  }
  const prior = state().publishedIds.length;
  if (prior === state().count) return;
  await verifyCatalogAfterDelete(run.page, state());
  const remaining = stage.files.slice(prior);
  const batches = splitPinduoduoVideoFiles(remaining.map((f) => f.file));
  const drafts: { page: Page; files: string[]; choices: number[] }[] = [];
  let offset = 0;
  await save({ phase: "uploading" });
  for (const files of batches) {
    await run.checkCurrent();
    const choices = remaining.slice(offset, offset + files.length).map((f) => f.declaration);
    const page = await run.openPage();
    retain(page);
    await uploadDraftBatch(
      page,
      uid,
      files,
      choices,
      run.timeoutMs,
      {
        prepare: async (file) => {
          const item = remaining.find((f) => f.file === file);
          if (!item || item.edited) throw Error("平台未接受已验收的成片规格，禁止擅自变更验收版本");
          await verifyRebuildFile(item);
          return preparePinduoduoResolutionRepair(file, run.signal);
        },
      },
      run.signal,
    );
    drafts.push({ page, files, choices });
    offset += files.length;
  }
  for (const file of remaining) await verifyRebuildFile(file);
  for (const draft of drafts) {
    retain(draft.page);
    await confirmDraftBatch(draft.page, uid, draft.files, draft.choices);
  }
  for (const { page, files, choices } of drafts) {
    retain(page);
    await run.checkCurrent();
    await verifyCatalogAfterDelete(run.page, state());
    // The last draft stays in front. Chromium throttles animation frames in
    // earlier tabs, so Playwright can take seconds per dropdown click.
    if (drafts.length > 1) await page.bringToFront();
    await confirmDraftBatch(page, uid, files, choices);
    if (!state().newTopic) await createNewTopic(page, run);
    else {
      await save({ phase: "binding" });
      await bindExisting(page, title);
    }
    const newTopic = state().newTopic;
    if (!newTopic || newTopic === state().topic) throw Error("缺少有效的新剧 ID，未发布");
    // The site's bind action can reset the content declaration for every card.
    if (drafts.length > 1) await page.bringToFront();
    await applyPinduoduoDeclarations(page, files, choices);
    if (state().publishedIds.length) await readPublished(run);
    try {
      await publishBatch(
        page,
        uid,
        files,
        choices,
        async () => {
          await run.checkCurrent();
          await save({ phase: "publishing", pendingCount: files.length });
        },
        async (ids) => {
          const publishedIds = [...state().publishedIds, ...ids];
          if (
            new Set(publishedIds).size !== publishedIds.length ||
            publishedIds.length > state().count
          )
            throw Error("新剧视频回执重复或超出总集数，需核对平台结果");
          // Persist the exact receipt set before the page settles. A crash or
          // delayed detail response must not turn these into ordered bindings.
          await save({ pendingIds: ids });
        },
        newTopic,
      );
    } catch (error) {
      if (error instanceof PinduoduoSubmissionRejected && state().phase === "publishing") {
        // Resume will also require an exact match against the existing bound prefix.
        await save({ phase: "created", pendingCount: undefined });
      }
      throw error;
    }
    const verified = await readPublished(run);
    await save({
      phase: "verifying",
      publishedIds: verified,
      pendingCount: undefined,
      pendingIds: undefined,
      bindingIntent: undefined,
    });
    retain();
  }
  if (state().publishedIds.length !== state().count) throw Error("新剧未全部绑定，请核对");
}
