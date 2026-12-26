import type { Page } from "playwright";
import { readTopic, agreements, type Topic } from "./episode-api.js";
import { episodeRecords, appendEntries, type Entry } from "./episode-journal.js";
import { digest } from "./episode-media.js";
import { coverAuditIssue, detailAuditAlerts } from "./audit-alerts.js";
import { openCoverEditor, saveCoverEditor } from "./cover-editor.js";
import { titleRejectionNote } from "./cover-rejection.js";
import { confirmPlatformCover } from "./cover-image.js";

export type CoverGenerator = (title: string, reason: string, taskDir: string) => Promise<{ file: string; sha: string }>;
export type CoverSynopsis = { title: string; sources: { url: string; sheet: string; row: number; summary: string; pddSummary: string }[] };
export async function repairDramaCover(args: {
  page: Page; uid: string; dir: string; journal: string; detail: Topic;
  verify: () => Promise<void>; generate?: CoverGenerator; expectedSha?: string;
}) {
  const { page, uid, journal, dir, detail, verify } = args;
  const entries = [...(await episodeRecords(journal)).values()];
  if (!entries.length) throw Error("未找到已有改剧任务，无法保存封面修复进度");
  if (entries.some(ep => ep.title !== detail.topic_title)) throw Error("封面任务剧名与平台原剧不一致，停止核对");
  const blocked = entries.find(ep => ep.coverRepair?.stage === "title_rejected");
  if (blocked) return { stage: "title_rejected", topic: detail.topic_id, note: blocked.coverNote };
  let state = entries[0]!.coverRepair;
  const persist = async (coverRepair: NonNullable<Entry["coverRepair"]>, coverNote: string) => {
    const updatedAt = Date.now();
    state = { ...coverRepair, updatedAt };
    await appendEntries(journal, [...(await episodeRecords(journal)).values()].map(ep => ({
      ...ep, coverRepair: state, coverNote, coverCheckedAt: updatedAt,
      coverIssue: coverRepair.stage === "saved" ? undefined : ep.coverIssue,
    })));
  };
  const unchanged = (current: Topic, cover: string) => current.topic_id === detail.topic_id &&
    current.topic_title === detail.topic_title && current.topic_cover === cover &&
    JSON.stringify(current.order) === JSON.stringify(state?.order ?? detail.order);
  if (state && state.topic !== detail.topic_id) throw Error("封面修复记录的原剧 ID 不匹配");
  const reconcile = async (current: Topic) => {
    const saved = state!;
    const identityMatches = current.topic_id === saved.topic && current.topic_title === detail.topic_title;
    const orderMatches = JSON.stringify(current.order) === JSON.stringify(saved.order);
    let imageMatches = current.topic_cover === saved.targetCover;
    if (!imageMatches && saved.targetCover && current.topic_cover && current.topic_cover !== saved.originalCover && identityMatches && orderMatches)
      imageMatches = await confirmPlatformCover(saved.targetCover, current.topic_cover, saved);
    if (saved.targetCover && identityMatches && orderMatches && imageMatches) {
      await persist({ ...saved, stage: "saved", verification: undefined, observedCover: current.topic_cover },
        "新封面已保存，原有视频和集序已核对，等待平台复审。");
      return { stage: "saved", topic: detail.topic_id, file: saved.file, note: "已确认新封面保存结果，未重复提交。" };
    }
    const review = detailAuditAlerts(current).some(text => /(?:内容更新|封面|短剧).*审核中|正在审核/.test(text));
    const changedCover = current.topic_cover !== saved.originalCover;
    const conflict = !identityMatches || !orderMatches || (changedCover && !review);
    const note = !identityMatches ? "封面核对暂停：原剧身份已变化，请核对任务。"
      : !orderMatches ? "封面核对暂停：平台视频集序与保存请求不一致，已保留原请求。"
      : review ? "平台显示内容更新审核中，等待新封面回读确认，后台自动核对。"
      : changedCover ? "平台返回的封面地址与本次上传回执不同，保存结果待核对，未重复提交。"
      : saved.saveAcceptedAt ? "平台已接收封面保存，详情仍显示旧封面，后台继续核对。"
      : "尚未确认封面保存回执，平台详情仍显示旧封面，后台继续核对。";
    await persist({ ...saved, verification: conflict ? "conflict" : review ? "pending-review" : "waiting",
      observedCover: current.topic_cover }, note);
    return { stage: "waiting", topic: detail.topic_id, note };
  };
  if (args.expectedSha) {
    if (state?.stage !== "saved" || state.sha !== args.expectedSha ||
        !unchanged(detail, state.observedCover ?? state.targetCover ?? ""))
      throw Error("封面版本、保存状态或集序已变化，请重新核对");
    // Only discard the in-memory reference. The previous file and journal remain intact.
    state = undefined;
  } else if (state?.stage === "saving" || state?.stage === "saved") return reconcile(detail);
  const editor = await openCoverEditor(page, uid, detail.topic_id, detail.topic_title);
  const alerts = [...detailAuditAlerts(detail), ...editor.alerts];
  if (alerts.some(text => /审核中|正在审核/.test(text))) throw Error("平台仍在审核中，暂不更换封面");
  const issue = coverAuditIssue(alerts);
  if (!issue) throw Error("详情页未确认存在封面拒因，未生成或更换封面");
  if (!detail.topic_cover || detail.feeds_count !== detail.order.length) throw Error("原剧封面或完整集序未取得，停止修改");
  if (!state) {
    if (!args.generate) throw Error("尚未配置飞书简介查询与 AI 封面生成服务");
    const generated = await args.generate(detail.topic_title, issue, dir);
    if (generated.sha === args.expectedSha) throw Error("新封面与上次被拒版本相同，未提交");
    if (await digest(generated.file) !== generated.sha) throw Error("新封面文件在生成后发生变化");
    await persist({ topic: detail.topic_id, stage: "generated", originalCover: detail.topic_cover,
      file: generated.file, sha: generated.sha, order: detail.order, updatedAt: Date.now() }, "新封面已生成并复看，正在准备保存。");
  }
  const currentState = state!;
  if (await digest(currentState.file) !== currentState.sha) throw Error("新封面验收版本已变化，停止上传");
  await verify();
  const fresh = await readTopic(page, uid, detail.topic_id);
  if (detailAuditAlerts(fresh).some(text => /审核中|正在审核/.test(text))) throw Error("平台已转为审核中，未保存");
  if (!unchanged(fresh, currentState.originalCover)) throw Error("生成期间原剧封面或集序发生变化，未保存");
  const protocol = await agreements(page, uid);
  try {
    await saveCoverEditor(page, uid, fresh, currentState.file, protocol, verify, async targetCover => {
      await persist({ ...currentState, stage: "saving", targetCover }, "已发出封面保存请求，正在核对平台结果。");
    }, async () => {
      await persist({ ...state!, saveAcceptedAt: Date.now() }, "平台已接收封面保存，正在回读核对。");
    }, async rejection => {
      await persist({ ...state!, stage: "title_rejected", rejection }, titleRejectionNote(rejection));
    });
    return await reconcile(await readTopic(page, uid, detail.topic_id));
  } catch (error) {
    if (state?.stage === "title_rejected" && state.rejection)
      return { stage: "title_rejected", topic: detail.topic_id, note: titleRejectionNote(state.rejection) };
    await persist(state!, error instanceof Error ? error.message : String(error));
    throw error;
  }
}
