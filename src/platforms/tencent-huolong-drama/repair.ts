import type { RepairTask } from "../../../packages/tencent-huolong-drama-automation/src/automation/repair";
import { collectionAccounts } from "../shared/collection-accounts";

const platform = "tencent-huolong-drama";
export type Snapshot = { accountId: string; updatedAt: string; tasks: RepairTask[] };
async function invoke<T>(action: string, id: string): Promise<T> {
  if (!window.ipcRenderer) throw new Error("请在桌面应用中使用改剧");
  return window.ipcRenderer.invoke(`${platform}:repair:${action}`, id);
}
export const repair = {
  accounts: () => collectionAccounts.list(platform),
  status: () => collectionAccounts.status(platform),
  add: (accountId: string, accountName: string) => collectionAccounts.add(platform, { accountId, accountName, cron: null }),
  login: (id: string) => collectionAccounts.login(platform, id),
  list: (id: string) => invoke<Snapshot>("list", id),
  start: (id: string) => invoke<Snapshot>("start", id),
  progress: (id: string) => invoke<{ done: number; total: number | null } | null>("progress", id),
};

export const fieldLabels: Record<string, string> = {
  source_file_screenshot_files: "生成过程和工程文件截图", user_new_pic_hz: "横图封面",
  user_new_pic_vt: "竖图封面", user_karios_ranklist_pic: "榜单长图", user_title: "专辑标题",
  user_description: "专辑简介", video_second_title: "专辑副标题", is_ai_real_person_short_drama: "是否AI真人短剧",
  ai_creation_declaration: "AI创作声明", has_own_copyright: "是否自有版权",
  personal_commitment_letter_file: "承诺函", rights_supplementary_files: "版权补充材料",
};

export function repairRow(task: RepairTask, account: string) {
  const categories = new Set<string>();
  const messages: string[] = [];
  for (const [key, value] of Object.entries(task.error_reason)) {
    const label = Object.prototype.hasOwnProperty.call(fieldLabels, key) ? fieldLabels[key] : key;
    categories.add(label);
    messages.push(`【${label}】${value}`);
  }
  const detail = task.verify_status.desc_datil || "";
  for (const part of detail.split(/、(?=【|您提供的剧名)/)) {
    if (!part || part.includes("基础信息有误")) continue;
    const label = ["视频标题", "视频简介", "专辑简介", "专辑副标题", "专辑标题", "样片", "横图封面", "竖图封面", "是否AI真人短剧"]
      .find(word => part.includes(word)) ?? (part.includes("榜单") ? "榜单长图" : part.includes("剧名不符合") ? "专辑标题" : "其他");
    if (!categories.has(label) || label === "其他") messages.push(part);
    categories.add(label);
  }
  if (!categories.size) categories.add("待核实");
  const url = "https://mp.v.qq.com/kairos/list/edit?from=detail&cid=" + encodeURIComponent(task.cid) + "&cover_type=3";
  return {
    categories: [...categories],
    cells: [task.title, account, [...categories].join("、"), messages.join(" ｜ ") || detail || task.verify_status.desc || "未返回原因",
      task.cid, url, detail, JSON.stringify(task.error_reason), task.publish_date_desc, task.video_num,
      "未通过", task.verify_status.status, task.shelf_status.desc, task.shelf_status.status,
      ...Object.keys(fieldLabels).map(key => task.error_reason[key] ?? "")],
  };
}
