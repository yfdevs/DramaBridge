import { z } from "zod";

// feedId exceeds JavaScript's safe integer range. Refuse lossy numeric IDs.
export const pinduoduoRepairId = z.string().regex(/^\d+$/, "平台 ID 必须为完整数字字符串");
export const rejectedVideoPageSchema = z.object({
  success: z.literal(true),
  result: z.object({
    total: z.number().int().nonnegative(),
    feeds: z.array(z.object({
      feedId: pinduoduoRepairId, desc: z.string(), title: z.string().optional(),
      mediaUrl: z.string().nullish(), coverUrl: z.string().nullish(),
      memo: z.string().nullish(), publishTime: z.number().int().nonnegative(),
      status: z.number().int(), liveStatus: z.number().int().optional(),
    })),
  }),
});
export type PinduoduoRejectedFeed = z.infer<typeof rejectedVideoPageSchema>["result"]["feeds"][number];
export type PinduoduoRepairVideo = PinduoduoRejectedFeed & { creatorUid: string; subjectName: string; collectedAt: string; dramaTitle?: string; episodeNumber?: number; episodeCount?: number; dramaAuditStatus?: "审核通过" | "审核未通过" | "未核实"; videoStatus?: string };
export type PinduoduoRepairTopic = { id: string; title: string; episodes: number };
export type PinduoduoRepairCatalog = { creatorName?: string; creatorUid: string; fetchedAt: string; complete: boolean; topics: PinduoduoRepairTopic[] };
export const pinduoduoRepairStatuses = ["待分析", "分析中", "待修改", "修改中", "待人工复核", "待补传", "已补传", "待复审", "已完成", "忽略", "处理失败"] as const;
export type PinduoduoRepairStatus = typeof pinduoduoRepairStatuses[number];
export function pinduoduoRepairKey(feedId: string) {
  return pinduoduoRepairId.parse(feedId);
}
/** Names from the shared “问题修改参照表”; keep platform rejection text separately. */
export const pinduoduoRepairProblemTypes = ["不良导向", "第三方信息", "违反法律法规", "低质制作", "画面拼接", "疑似违规"] as const;
export function rejectionTags(reason: string) {
  const tags = pinduoduoRepairProblemTypes.filter(label => label === "画面拼接"
    ? /画面拼接|剪辑混乱/.test(reason)
    : reason.includes(label));
  // Unknown reasons stay verbatim in 拒绝原因. Never invent a new problem type.
  return tags;
}
/** Only explicit episode markers are parsed; trailing numbers alone are ambiguous. */
export function repairEpisodeTitle(title: string) {
  const match = title.match(/^(.*?)\s*[-—–]?\s*第\s*(\d+)\s*集\s*$/);
  return match ? { drama: match[1]!.trim().replace(/[-—–]\s*$/, "").trim(), episode: match[2]! } : { drama: "", episode: "" };
}

/** Match the complete platform drama title, never the list row number. */
export function matchRepairEpisode(title: string, topics: PinduoduoRepairTopic[]) {
  const explicit = repairEpisodeTitle(title);
  const matches = topics.flatMap(topic => {
    const suffix = title.startsWith(topic.title) ? title.slice(topic.title.length).trim() : "";
    const number = explicit.drama === topic.title ? Number(explicit.episode) : /^[-—–]?\s*\d+$/.test(suffix) ? Number(suffix.replace(/^[-—–]\s*/, "")) : 0;
    return Number.isSafeInteger(number) && number > 0 && number <= topic.episodes ? [{ dramaTitle: topic.title, episodeNumber: number, episodeCount: topic.episodes }] : [];
  });
  return matches.length === 1 ? matches[0] : undefined;
}
