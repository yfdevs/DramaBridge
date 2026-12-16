/**
 * Fetch the user's Pinduoduo MCN shortplay list and episode audit metadata in-page.
 * No UI clicks, editing, publish, or delete actions are performed.
 * Requires Ego Lite with an active login at mcn.pinduoduo.com.
 * Run: ego-browser nodejs -e "await import('file:///D:/WebDesign/CodeWorkspace/dramabridge/scripts/pdd-shortplay-audit.mjs')"
 */
const UID = "7735796497358";
const START_URL = `https://mcn.pinduoduo.com/home/creator/shortplayManage?uid=${UID}`;
const LIST_API = "/mms/gaia/topic/list";
const DETAIL_API = "/mms/gaia/topic/query/detail";
const CONCURRENCY = 8;
const task = await taskSpace("Pinduoduo shortplay API audit");
const page = (await task.pages())[0] ?? await task.newPage();
if (!(await page.url()).startsWith("https://mcn.pinduoduo.com/")) await page.goto(START_URL);
const fs = await import("node:fs/promises");
const outDir = "D:/WebDesign/CodeWorkspace/dramabridge/reports";
await fs.mkdir(outDir, { recursive: true });

async function postJson(path, body) {
  return page.evaluate(async ({ path, body }) => {
    const response = await fetch(path, {
      method: "POST", credentials: "include",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body)
    });
    const json = await response.json();
    if (!response.ok || !json.success) throw new Error(`${path} ${response.status}: ${json.error_msg || JSON.stringify(json)}`);
    return json.result;
  }, { path, body });
}

// Page cursor is supplied by the site's own API (10 records per page).
const topics = [];
let cursor = null;
let expectedTotal = null;
let listPages = 0;
do {
  const result = await postJson(LIST_API, {
    include_status: [0, 3, 1, 2], page_context: cursor, tab_type: 1,
    need_show_offline: false, wait_online: false, anchor_uid: UID
  });
  listPages++;
  expectedTotal = result.total_count ?? expectedTotal;
  topics.push(...(result.topic_list || []));
  cursor = result.topic_list?.at(-1)?.page_context || null;
  console.log(`已读取短剧列表 ${topics.length}/${expectedTotal ?? "?"}`);
  if (!result.has_more) break;
  if (!cursor || listPages > 300) throw new Error("列表游标异常或页数超出预期，已停止以避免重复请求。");
} while (true);

const detailById = new Map();
const errors = [];
for (let start = 0; start < topics.length; start += CONCURRENCY) {
  const group = topics.slice(start, start + CONCURRENCY);
  const results = await page.evaluate(async ({ ids, uid, path }) => {
    return Promise.all(ids.map(async id => {
      try {
        const response = await fetch(path, {
          method: "POST", credentials: "include",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ topic_id: id, anchor_uid: uid })
        });
        const json = await response.json();
        if (!response.ok || !json.success) return { id, error: json.error_msg || `HTTP ${response.status}` };
        return { id, data: json.result };
      } catch (error) { return { id, error: String(error) }; }
    }));
  }, { ids: group.map(t => t.topic_id), uid: UID, path: DETAIL_API });
  for (const item of results) {
    if (item.data) detailById.set(item.id, item.data);
    else errors.push({ topic_id: item.id, error: item.error });
  }
  if ((start + group.length) % 40 === 0 || start + group.length === topics.length) {
    const progress = buildReport(topics, detailById, errors, expectedTotal, listPages);
    await saveReport(progress, false);
    console.log(`已读取剧集详情 ${detailById.size}/${topics.length}，问题集 ${progress.issueEpisodeCount}`);
  }
}

const report = buildReport(topics, detailById, errors, expectedTotal, listPages);
await saveReport(report, true);
console.log(JSON.stringify({
  expectedTotal: report.expectedDramaCount,
  listedDramas: report.listedDramaCount,
  loadedDetails: report.loadedDetailCount,
  detailErrors: report.detailErrors.length,
  dramasWithEpisodeIssues: report.dramasWithEpisodeIssues,
  dramasWithPlatformRejections: report.dramasWithPlatformRejections,
  dramasWithUploadFailureTips: report.dramasWithUploadFailureTips,
  issueEpisodeCount: report.issueEpisodeCount,
  files: ["reports/pdd-shortplay-summary.json", "reports/pdd-shortplay-issues.csv", "reports/pdd-shortplay-audit.json"]
}, null, 2));

function buildReport(list, detailMap, errors, expected, pages) {
  const dramas = list.map(item => {
    const detail = detailMap.get(item.topic_id);
    const feeds = detail?.feed_list || [];
    const issues = feeds.map((feed, index) => {
      const rejectTip = feed.reject_tip || "";
      const durationMs = feed.duration ?? null;
      const issueTypes = [];
      if (feed.status === 3 || rejectTip) issueTypes.push(rejectTip || "平台标记单集异常（未返回审核原因）");
      if (durationMs != null && durationMs < 30000) issueTypes.push("单集时长低于30秒（飞书参照要求）");
      return {
        episode: Number((feed.desc || "").match(/-(\d+)$/)?.[1] || index + 1),
        title: feed.desc || "", status: feed.status, rejectTip,
        durationMs, feedId: feed.feed_id || "", issueTypes
      };
    }).filter(feed => feed.issueTypes.length);
    const statusNames = { 0: "待完结/审核中", 1: "审核通过", 2: "审核失败", 3: "已下线或单集失效" };
    return {
      topicId: item.topic_id, title: item.title, dramaStatus: statusNames[item.status] || String(item.status),
      statusCode: item.status, expectedEpisodes: item.plan_count ?? item.feeds_count ?? detail?.feeds_count ?? 0,
      loadedEpisodes: feeds.length, rejectedEpisodeCount: issues.filter(e => e.status === 3 || e.rejectTip).length,
      problemEpisodeCount: issues.length,
      listIssue: item.reject_tips || "", uploadFailureTip: item.short_feed_failed_tips || "",
      episodes: issues,
      detailLoaded: Boolean(detail)
    };
  });
  const issueEpisodeCount = dramas.reduce((sum, d) => sum + d.problemEpisodeCount, 0);
  const under30SecondEpisodeCount = dramas.reduce((sum, d) => sum + d.episodes.filter(e => e.issueTypes.includes("单集时长低于30秒（飞书参照要求）")).length, 0);
  return {
    collectedAt: new Date().toISOString(), accountUid: UID, listApi: LIST_API, detailApi: DETAIL_API,
    expectedDramaCount: expected, listedDramaCount: list.length, listPages: pages,
    loadedDetailCount: detailMap.size, detailErrors: errors, issueEpisodeCount, under30SecondEpisodeCount,
    dramasWithEpisodeIssues: dramas.filter(d => d.problemEpisodeCount).length,
    dramasWithPlatformRejections: dramas.filter(d => d.rejectedEpisodeCount).length,
    dramasWithUploadFailureTips: dramas.filter(d => d.uploadFailureTip).length, dramas
  };
}

async function saveReport(report, final) {
  const csvRows = [["短剧名","短剧状态","短剧ID","总集数","问题集数","问题集标题","单集状态码","问题类型/审核原因","视频时长(秒)"]];
  for (const drama of report.dramas) {
    for (const episode of drama.episodes) csvRows.push([
      drama.title, drama.dramaStatus, drama.topicId, drama.expectedEpisodes, episode.episode,
      episode.title, episode.status, episode.issueTypes.join("；"), episode.durationMs == null ? "" : (episode.durationMs / 1000).toFixed(1)
    ]);
    if (drama.uploadFailureTip) csvRows.push([drama.title, drama.dramaStatus, drama.topicId, drama.expectedEpisodes, "", "", "", `剧级提示：${drama.uploadFailureTip}`, ""]);
  }
  const esc = value => `"${String(value ?? "").replaceAll('"', '""')}"`;
  const csv = "\uFEFF" + csvRows.map(row => row.map(esc).join(",")).join("\r\n");
  const compact = {
    ...report,
    dramas: report.dramas.map(({ episodes, ...d }) => ({ ...d, problemEpisodes: episodes }))
  };
  await fs.writeFile(`${outDir}/pdd-shortplay-audit.json`, JSON.stringify(compact, null, 2), "utf8");
  await fs.writeFile(`${outDir}/pdd-shortplay-issues.csv`, csv, "utf8");
  const summary = {
    collectedAt: report.collectedAt, expectedDramaCount: report.expectedDramaCount,
    listedDramaCount: report.listedDramaCount, loadedDetailCount: report.loadedDetailCount,
    detailErrors: report.detailErrors, dramasWithEpisodeIssues: report.dramasWithEpisodeIssues,
    dramasWithPlatformRejections: report.dramasWithPlatformRejections,
    issueEpisodeCount: report.issueEpisodeCount, under30SecondEpisodeCount: report.under30SecondEpisodeCount,
    dramasWithUploadFailureTips: report.dramasWithUploadFailureTips,
    dramas: report.dramas.map(({ episodes, ...d }) => ({ ...d, issueTypes: [...new Set(episodes.flatMap(e => e.issueTypes))] }))
  };
  await fs.writeFile(`${outDir}/pdd-shortplay-summary.json`, JSON.stringify(summary, null, 2), "utf8");
}
