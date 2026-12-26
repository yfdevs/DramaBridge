import { randomInt } from "node:crypto";
import path from "node:path";
import type { Page } from "playwright";
import type { StudioPointer } from "./pointer.js";
import { setTimeout as sleep } from "node:timers/promises";
import { studioMessage, type StudioLog } from "./log.js";

const kinds = { character: "人物资产", location: "场景图", prop: "道具" };
interface Project {
  id: string;
  folder: string;
  job?: {
    id: string; status: string; message: string;
    phase?: string; completed?: number; total?: number;
    errors?: { episode?: number; assetId?: string; message: string }[];
  };
  episodes: {
    number: number;
    status: string;
    error?: string;
    sourceCoverage?: { promptsComplete: boolean };
    shots: { id: string; start: number; end: number }[];
  }[];
  assets: { id: string; kind: string; episodes: number[]; imageUrl: string;
    name?: string; archived?: boolean; mergedInto?: string; error?: string }[];
}

export function firstFour(project: Project) {
  const episodes = [...project.episodes].sort((a, b) => a.number - b.number).slice(0, 4);
  if (episodes.length !== 4) throw new Error("剧目至少需要四集视频");
  return episodes;
}

function scopedAssets(project: Project) {
  const numbers = firstFour(project).map((e) => e.number);
  return project.assets.filter((a) => !a.archived && !a.mergedInto && a.episodes.some((n) => numbers.includes(n)));
}

function unfinished(project: Project) {
  return firstFour(project).filter(e => !e.shots.length || !(e.sourceCoverage?.promptsComplete ?? e.status === "complete"));
}

export function nextAction(project: Project) {
  if (unfinished(project).length) return "reconstruct";
  if (scopedAssets(project).some((a) => !a.imageUrl)) return "assets";
  return null;
}

// Sample without replacement. The second index skips the first selection.
function pickPair<T>(items: T[], draw: (limit: number) => number) {
  const first = draw(items.length);
  const second = draw(items.length - 1);
  return [items[first], items[second >= first ? second + 1 : second]];
}

export function planTour(project: Project, draw: (limit: number) => number = randomInt) {
  const available = scopedAssets(project);
  const assets = Object.entries(kinds).map(([kind, label]) => {
    const cards = available.filter((a) => a.kind === kind && a.imageUrl);
    if (cards.length < 2) throw new Error(label + "不足两张，请在大狗熊补齐前四集资产后重试");
    return { kind, cards: pickPair(cards, draw) };
  });
  const screenshots = firstFour(project).map((e) => {
    const shot = e.shots.find((s) => s.end - s.start >= 5) ?? e.shots.find((s) => s.end > s.start);
    if (!shot) throw new Error("第 " + e.number + " 集缺少可截图的分镜");
    const backup = e.shots.find(s => s.id !== shot.id && s.end - s.start >= 5);
    return { number: e.number, shot, backup };
  });
  const playable = screenshots.filter(({ shot }) => shot.end - shot.start >= 5);
  if (playable.length < 2) throw new Error("前四集中至少需要两集包含可播放 5 秒的分镜");
  return { assets, episodes: pickPair(playable, draw), screenshots };
}

async function projectResponse(page: Page, endpoint: string, click: string): Promise<Project> {
  const [response] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === "/api/ai-studio/" + endpoint, {
      timeout: 120000,
    }),
    page.locator(click).click(),
  ]);
  const value = await response.json();
  if (!response.ok() || !value.project) throw new Error(value.error || "大狗熊工作台请求失败");
  return value.project;
}

async function readProject(page: Page, id: string): Promise<Project> {
  return page.evaluate(async (projectId) => {
    const response = await fetch("/api/ai-studio/project?id=" + encodeURIComponent(projectId));
    const result = await response.json();
    if (!response.ok || !result.project) throw new Error(result.error || "无法读取工作台项目");
    return result.project;
  }, id);
}

async function selectEpisodes(page: Page, numbers: number[]) {
  const checked = page.locator("[data-select-episode]:checked");
  const selected = () =>
    checked.evaluateAll((nodes) =>
      nodes.map((node) => Number(node.getAttribute("data-select-episode"))),
    );
  for (const n of await selected()) {
    if (!numbers.includes(n)) await page.locator('[data-select-episode="' + n + '"]').uncheck();
  }
  for (const n of numbers) await page.locator('[data-select-episode="' + n + '"]').check();
  const actual = await selected();
  if (actual.length !== numbers.length || !numbers.every((n) => actual.includes(n)))
    throw new Error("工作台集数选择失败");
}

function issues(project: Project) {
  const errors = new Set<string>();
  for (const issue of project.job?.errors ?? []) {
    const asset = project.assets.find(a => a.id === issue.assetId);
    const label = issue.episode ? "第" + issue.episode + "集" : asset?.name || issue.assetId || "模型任务";
    errors.add(label + "：" + studioMessage(issue.message));
  }
  for (const e of unfinished(project)) errors.add("第" + e.number + "集：" + studioMessage(e.error || "分镜分析未完成"));
  for (const a of scopedAssets(project)) {
    if (!a.imageUrl && a.error) errors.add((a.name || a.id) + "：" + studioMessage(a.error));
  }
  return [...errors];
}

type Action = NonNullable<ReturnType<typeof nextAction>>;

export async function completeProject(
  project: Project, start: (action: Action, numbers: number[]) => Promise<Project>, log: StudioLog,
) {
  let details: string[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const action = nextAction(project);
    if (!action) break;
    const numbers = (action === "reconstruct" ? unfinished(project) : firstFour(project)).map(e => e.number);
    log(attempt ? "warn" : "info", (attempt ? "自动续做一次，" : "开始处理，") +
      (action === "assets" ? "补全资产图" : "分析分镜") + "，集数 " + numbers.join("、"));
    const id = project.id;
    project = await start(action, numbers);
    if (project.id !== id) throw new Error("工作台返回了其他项目，已停止处理");
    const job = project.job;
    details = issues(project);
    const missing = scopedAssets(project).filter(a => !a.imageUrl).length;
    const summary = "工作台任务 " + (job?.id || "未知") + " · " + job?.status +
      "，未完成分镜 " + unfinished(project).length + " 集，缺少资产图 " + missing + " 张";
    log(job?.status === "complete" ? "info" : "warn", summary);
    for (const reason of details) log("warn", reason);
    if (!job || !["complete", "partial", "no_work"].includes(job.status))
      throw new Error(studioMessage(job?.message || "工作台任务未完成") + (details.length ? "\n" + details[0] : ""));
    if (!unfinished(project).length) {
      try {
        const plan = planTour(project);
        if (missing || job.status === "partial")
          log("warn", "已有分镜及资产满足录屏和截图要求，跳过未使用的资产图");
        return plan;
      } catch (error) {
        if (!missing || attempt || job.status === "no_work")
          throw new Error([studioMessage(error), ...details.slice(0, 2)].join("\n"), { cause: error });
      }
    }
    if (job.status === "no_work" || details.some(reason =>
      /余额不足|无权限|无权访问|鉴权失败|密钥无效|已停止重复提交|\b(?:401|403)\b/i.test(reason))) break;
  }
  if (unfinished(project).length || nextAction(project))
    throw new Error(["大狗熊仍缺少分镜或资产图，请查看实时日志", ...details.slice(0, 3)].join("\n"));
  return planTour(project);
}

async function openProject(page: Page, id: string) {
  await page.goto(new URL("/ai-studio?project=" + encodeURIComponent(id), page.url()).href,
    { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.locator("[data-episode]").first().waitFor();
  if ((await page.locator("#projectSelect").inputValue()) !== id) throw new Error("录屏项目不匹配");
}

export async function prepare(page: Page, folder: string, progress: (text: string, stageFraction?: number) => void, log: StudioLog, signal?: AbortSignal) {
  await page.waitForFunction(() =>
    document.querySelector("#importDialog[open], .workspace:not([inert]) [data-episode]"),
    undefined, { polling: 250, timeout: 60000 },
  ).catch(error => {
    if (error.name !== "TimeoutError") throw error;
    throw new Error("工作台加载超过 60 秒，未显示导入窗口或剧集列表，请检查大狗熊能否正常打开项目");
  });
  if (!(await page.locator("#importDialog").isVisible()))
    await page.locator("#chooseProjectButton").click();
  await page.locator("#importFolder").fill(folder);
  let project = await projectResponse(page, "import", "#confirmImport");
  if (path.resolve(project.folder).toLowerCase() !== path.resolve(folder).toLowerCase()
      || project.episodes.length !== 4) {
    throw new Error("大狗熊导入的目录或集数与本次擦除结果不一致，已停止录屏");
  }
  await page.locator("#importDialog").waitFor({ state: "hidden", timeout: 120000 });
  if ((await page.locator("#projectSelect").inputValue()) !== project.id)
    throw new Error("打开的工作台项目不匹配");
  if (["running", "pausing"].includes(project.job?.status ?? ""))
    throw new Error("工作台项目正在处理，请稍后重试");
  log("info", "大狗熊已导入四集，项目 " + project.id);
  let retry = false;
  const plan = await completeProject(project, async (action, numbers) => {
    if (retry) await openProject(page, project.id);
    await selectEpisodes(page, numbers);
    if (!(await page.locator("#apiDot.ready").count())) throw new Error("请先在大狗熊配置 AI 模型");
    progress((retry ? "正在续做" : "正在处理") + (action === "assets" ? "缺失资产图" : "分镜及资产图"));
    retry = true;
    await page.locator("#agentButton").click();
    await page.locator("#batchAction").selectOption(action);
    if (action === "reconstruct") await page.locator("#generateImages").check();
    signal?.throwIfAborted();
    project = await projectResponse(page, "start", "#analyzeAll");
    const job = project.job?.id;
    if (!job) throw new Error("大狗熊未返回任务编号");
    const deadline = Date.now() + 3 * 3600000;
    let last = "";
    while (["running", "pausing"].includes(project.job?.status ?? "")) {
      const state = project.job!;
      const phases: Record<string, string> = { prepare: "准备任务", index: "建立时间轴", analysis: "分析分镜",
        analyze: "分析分镜", assets: "生成资产图", reconstruct: "分析分镜" };
      const current = "大狗熊 · " + (phases[state.phase || action] || "处理中") + " " + (state.completed ?? 0) + "/" + (state.total ?? 0);
      if (last !== current) {
        progress(current, state.total ? (state.completed ?? 0) / state.total : undefined);
        last = current;
      }
      if (Date.now() > deadline) throw new Error("等待工作台生成超时，请在工作台查看进度");
      await sleep(3000, undefined, { signal });
      project = await readProject(page, project.id);
      if (project.job?.id !== job) throw new Error("工作台任务发生变化");
    }
    return project;
  }, log);
  await openProject(page, project.id);
  return plan;
}

export class PreviewError extends Error {
  constructor(readonly episode: number, reason: unknown) {
    super("第 " + episode + " 集分镜预览失败，" + studioMessage(reason));
  }
}

export async function startPreview(page: Page, id: string, pointer?: StudioPointer) {
  const media = page.locator('[data-video-shot="' + id + '"]');
  const video = media.locator("video");
  await media.waitFor();
  // Restore an overview even if the previous session left the canvas zoomed or scrolled.
  const width = page.locator('[data-canvas-action="width"]');
  if (pointer) await pointer.click(width);
  else await width.click();
  await sleep(randomInt(220, 410));
  if (
    !(await media.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const view = el.closest(".canvas-viewport")!.getBoundingClientRect();
      return (
        box.top >= view.top &&
        box.bottom < view.bottom - 100 &&
        box.left >= view.left &&
        box.right <= view.right
      );
    }))
  ) {
    await page.locator(".canvas-shot-select").selectOption(id);
  }
  await video.evaluate((v: HTMLVideoElement) => {
    v.muted = true;
  });
  const play = media.locator("[data-canvas-preview]");
  if (pointer) await pointer.click(play, 60000);
  else await play.click({ timeout: 60000 });
  // Leaving the card can pause a hover preview. Keep the recording pointer
  // near the edge and re-resolve the video if the workbench replaces it.
  const box = await media.boundingBox();
  if (pointer && box) await pointer.move(box.x + box.width * 0.08, box.y + box.height * 0.8);
  const started = Date.now();
  let previous = -1, retried = false, resumed = false;
  let reason = "视频尚未加载";
  while (Date.now() - started < 30000) {
    const state = await video.evaluate((v: HTMLVideoElement) => ({
      source: !!(v.currentSrc || v.src || v.srcObject || v.querySelector("source[src]")),
      time: v.currentTime, paused: v.paused, ended: v.ended, ready: v.readyState,
      error: v.error?.code,
    }), undefined, { timeout: 5000 });
    if (state.error) {
      reason = ["", "加载中断", "视频读取失败", "视频解码失败", "视频格式或路径不可用"][state.error] || "视频加载失败";
    } else if (!state.paused && !state.ended && state.ready >= 2 && state.time > previous && previous >= 0) {
      return video;
    } else {
      reason = !state.source ? "未加载视频源" : state.paused ? "播放器已暂停"
        : state.ready < 2 ? "视频缓冲超时" : "播放进度停在 " + state.time.toFixed(1) + " 秒";
    }
    previous = state.time;
    const elapsed = Date.now() - started;
    if (!retried && (state.error || (!state.source && elapsed >= 1500))) {
      retried = true;
      if (state.source) await video.evaluate((v: HTMLVideoElement) => v.load());
      else await play.click({ timeout: 5000 });
      resumed = false;
    } else if (state.error) {
      break;
    } else if (!resumed && state.source && (state.paused || state.ended) && elapsed >= 400) {
      resumed = true;
      await video.evaluate((v: HTMLVideoElement) => {
        v.muted = true;
        if (v.ended) v.currentTime = 0;
        void v.play().catch(() => {});
      });
    } else if (!retried && elapsed >= 8000 && state.source) {
      retried = true;
      await video.evaluate((v: HTMLVideoElement) => v.load());
      resumed = false;
    }
    await sleep(125);
  }
  throw new Error(reason + "，请检查该集分镜视频能否在工作台中播放");
}

export function screenshotName(episode?: number) {
  return episode === undefined ? "剧创_人物资产.png" : "剧创_第" + episode + "集.png";
}

export async function captureScreenshots(
  page: Page,
  plan: ReturnType<typeof planTour>,
  dir: string,
  progress: (message: string, stageFraction?: number) => void,
) {
  // Reload the same project to remove the recording cursor and reset the canvas.
  const projectId = await page.locator("#projectSelect").inputValue();
  await page.reload({ waitUntil: "domcontentloaded", timeout: 60000 });
  await page.locator("[data-episode]").first().waitFor();
  if ((await page.locator("#projectSelect").inputValue()) !== projectId)
    throw new Error("截图项目不匹配");
  // The recording is saved before the five screenshots begin.
  progress("正在截图 1/5 " + screenshotName(), 1 / 6);
  await page.locator('[data-view="character"]').click();
  await page.mouse.move(1, 1);
  await page.locator(".asset-grid .asset-picture img").first().waitFor();
  await page.locator(".asset-grid img").evaluateAll(async (images) => {
    await document.fonts.ready;
    await Promise.all(
      images
        .filter((img) => {
          const box = img.getBoundingClientRect();
          return box.top < innerHeight && box.bottom > 0;
        })
        .map((img) => (img as HTMLImageElement).decode()),
    );
  });
  await page.screenshot({ path: path.join(dir, screenshotName()) });
  for (const [i, { number, shot, backup }] of plan.screenshots.entries()) {
    const name = screenshotName(number);
    progress("正在截图 " + (i + 2) + "/5 " + name, (i + 2) / 6);
    await page.locator('[data-episode="' + number + '"]').click();
    await page.locator('.episode-row.active[data-episode="' + number + '"]').waitFor();
    const video = await startPreview(page, shot.id).catch(async error => {
      if (!backup) throw new PreviewError(number, error);
      progress("第 " + number + " 集预览异常，正在切换分镜截图", (i + 2) / 6);
      return startPreview(page, backup.id).catch(reason => { throw new PreviewError(number, reason); });
    });
    await video.evaluate(
      async (v: HTMLVideoElement) => {
        const time = Math.min(1.5, v.duration / 2);
        const deadline = performance.now() + 15000;
        while (v.currentTime < time && !v.ended) {
          if (v.error || !v.isConnected || performance.now() > deadline)
            throw new Error("分镜截图时播放中断");
          await new Promise(resolve => setTimeout(resolve, 50));
        }
      },
      undefined,
      { timeout: 15000 },
    );
    await page.screenshot({ path: path.join(dir, name) });
    await video.evaluate((v: HTMLVideoElement) => v.pause());
  }
}

async function playOnCanvas(page: Page, id: string, pointer: StudioPointer) {
  const video = await startPreview(page, id, pointer);
  // Scroll in short bursts while the clip plays. Keep the video clear of the toolbar and minimap.
  const count = randomInt(2, 5);
  const gestures = Array.from({ length: count }, (_, index) => ({
    at: Math.floor((3800 * index) / count) + randomInt(340, 720),
    distance:
      index === 0
        ? randomInt(85, 166)
        : (index === count - 1 || randomInt(3) === 0 ? -1 : 1) * randomInt(42, 120),
    duration: randomInt(260, 650),
  }));
  await video.evaluate(
    async (v: HTMLVideoElement, moves) => {
      const viewport = v.closest(".canvas-viewport")!;
      const deadline = performance.now() + 15000;
      let index = 0,
        sent = 0;
      while (v.currentTime < 5) {
        if (v.error || v.ended || !v.isConnected || performance.now() > deadline)
          throw new Error("分镜小窗未能播放满 5 秒");
        const move = moves[index];
        const elapsed = v.currentTime * 1000;
        if (move && elapsed >= move.at) {
          const t = Math.min(1, (elapsed - move.at) / move.duration);
          const target = move.distance * (1 - Math.pow(1 - t, 3));
          const view = viewport.getBoundingClientRect();
          const box = v.getBoundingClientRect();
          const upper = Math.max(0, box.top - view.top - 50);
          const lower = Math.min(0, box.bottom - view.bottom + 135);
          const deltaY = Math.max(lower, Math.min(upper, target - sent));
          viewport.dispatchEvent(
            new WheelEvent("wheel", { deltaY, bubbles: true, cancelable: true }),
          );
          sent = target;
          if (t === 1) {
            index++;
            sent = 0;
          }
        }
        await new Promise(resolve => setTimeout(resolve, 16));
      }
      v.pause();
    },
    gestures,
    { timeout: 18000 },
  );
}

export async function tour(page: Page, plan: ReturnType<typeof planTour>, pointer: StudioPointer) {
  await sleep(randomInt(500, 1250));
  for (const { kind, cards } of plan.assets) {
    await pointer.click(page.locator('[data-view="' + kind + '"]'));
    await page.locator(".asset-grid").waitFor();
    await sleep(randomInt(850, 1950));
    for (const card of cards) {
      await pointer.click(page.locator('.asset-picture[data-asset="' + card.id + '"]'));
      await page
        .locator("#assetDialog[open] img.asset-large")
        .evaluate((image: HTMLImageElement) => image.decode());
      const heading = await page.locator("#assetDialog .dialog-heading").boundingBox();
      if (heading) {
        await sleep(randomInt(90, 260));
        await pointer.move(
          heading.x + (heading.width * randomInt(35, 89)) / 100,
          heading.y + (heading.height * randomInt(30, 69)) / 100,
        );
      }
      await sleep(randomInt(1300, 2550));
      await pointer.click(page.locator('#assetDialog [aria-label="关闭"]'));
      await sleep(randomInt(420, 1350));
    }
  }
  for (const { number, shot } of plan.episodes) {
    await pointer.click(page.locator('[data-episode="' + number + '"]'));
    await page.locator('.episode-row.active[data-episode="' + number + '"]').waitFor();
    try {
      await playOnCanvas(page, shot.id, pointer);
    } catch (error) {
      throw new PreviewError(number, error);
    }
  }
}
