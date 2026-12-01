import { releaseLocalMaterial } from "@dramabridge/media-assets";
import path from "node:path";
import { mkdir } from "node:fs/promises";
import {
  captureAutomationFailureDiagnostics,
  formatAutomationErrorReport,
} from "@dramabridge/automation-logging";
import { isNonRetryableBaiduNetdiskResourceError } from "@dramabridge/media-assets";
import type { Page } from "playwright";
import {
  claimNextBaiduDramaTaskApi,
  reportBaiduDramaTaskErrorApi,
  reportBaiduDramaTaskSuccessApi,
} from "../api/task.js";
import {
  baiduDramaLoginStateFromUrl,
  prepareBaiduDramaTaskPolling,
  launchBaiduDramaBrowserContext,
} from "../automation/browser-session.js";
import { runBaiduDramaPublishTask } from "../automation/publish-runner.js";
import { BAIDU_DRAMA_CREATE_URL, BAIDU_DRAMA_LOGIN_URL } from "../shared/constants.js";
import {
  cleanupOldBaiduDramaLogFiles,
  errorLog,
  flushBaiduDramaLogs,
  log,
  warn,
} from "../shared/logger.js";
import {
  baiduDramaLocalRoot,
  baiduDramaResourceName,
  prepareBaiduDramaResources,
} from "../shared/resources.js";
import type {
  BaiduDramaRuntime,
  BaiduDramaRuntimeOptions,
  BaiduDramaRuntimeStatus,
  BaiduDramaTaskFailStage,
  ClaimedBaiduDramaTask,
} from "../shared/types.js";

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function isBaiduDailyPublishLimitError(error: unknown) {
  const message = errorMessage(error);
  return (
    message.includes("BAIDU_DRAMA_FORM_ERROR") &&
    /今日还可发布\s*0\s*篇内容/.test(message)
  );
}

export function nextBaiduTaskClaimResumeAt(now = new Date()) {
  const resumeAt = new Date(now);
  resumeAt.setDate(resumeAt.getDate() + 1);
  resumeAt.setHours(1, 0, 0, 0);
  return resumeAt.getTime();
}

export function isBaiduInformationConfirmNotClosedError(error: unknown) {
  return errorMessage(error).includes("BAIDU_DRAMA_INFORMATION_CONFIRM_NOT_CLOSED");
}

export function isBaiduCoverSlotNotReadyError(error: unknown) {
  return /BAIDU_DRAMA_COVER_SLOT_(?:NOT_READY|LOST)/.test(errorMessage(error));
}

export function isBaiduDropdownOptionNotFoundError(error: unknown) {
  return errorMessage(error).includes("BAIDU_DRAMA_DROPDOWN_OPTION_NOT_FOUND");
}

async function runPublishTaskWithPageRefreshRetry(
  page: Page,
  task: ClaimedBaiduDramaTask,
  options: BaiduDramaRuntimeOptions,
) {
  try {
    await runBaiduDramaPublishTask(page, task, options);
  } catch (error) {
    const informationConfirmNotClosed = isBaiduInformationConfirmNotClosedError(error);
    const coverSlotNotReady = isBaiduCoverSlotNotReadyError(error);
    const dropdownOptionNotFound = isBaiduDropdownOptionNotFoundError(error);
    if (
      (!informationConfirmNotClosed && !coverSlotNotReady && !dropdownOptionNotFound)
      || page.isClosed()
    ) throw error;

    const retryReason = coverSlotNotReady
      ? "cover-slot-not-ready"
      : dropdownOptionNotFound
        ? "dropdown-option-not-found"
        : "information-confirm-not-closed";

    warn(
      options,
      coverSlotNotReady
        ? "[baidu-drama] 封面上传后未回填，刷新任务页面并从头重填一次"
        : dropdownOptionNotFound
          ? "[baidu-drama] 页面下拉选项未加载，刷新任务页面并从头重填一次"
        : "[baidu-drama] 短剧信息确认弹窗未关闭，刷新任务页面并从头重试一次",
      {
        accountTaskId: task.accountTaskId,
        error,
        retryReason,
      },
      "task",
    );
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
    await runBaiduDramaPublishTask(page, task, options);
  }
}

function failStage(error: unknown): BaiduDramaTaskFailStage {
  const message = errorMessage(error);
  if (/LOGIN/i.test(message)) return "LOGIN";
  if (/FILE|UPLOAD|VIDEO|COVER|POSTER|文件|上传|视频|封面|海报/i.test(message))
    return "UPLOAD_FILE";
  if (/FORM|FIELD|LOCATOR|STRICT MODE|SELECT|OPTION|表单|字段|填写|选择/i.test(message)) {
    return "FILL_FORM";
  }
  if (/SUBMIT|CAPTCHA|安全验证|提交/i.test(message)) return "SUBMIT";
  return "OTHER";
}

async function ensureNetdiskResource(
  task: ClaimedBaiduDramaTask,
  options: BaiduDramaRuntimeOptions,
) {
  const shareText = task.playlet.baiduPanResourceLink?.trim();
  if (!shareText) return;
  if (!options.ensureBaiduNetdiskResource) {
    throw new Error("任务包含百度网盘链接，但百度短剧运行时未接入网盘下载能力");
  }
  const maxAttempts = Math.max(0, options.baiduNetdiskDownloadRetryAttempts ?? 3) + 1;
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await options.ensureBaiduNetdiskResource({
        shareText,
        resourceName: baiduDramaResourceName(task),
        localEpisodeVideoRoot: baiduDramaLocalRoot(options),
        episodeCount: task.playlet.episodeCount,
        requiredPosterImages: 1,
        posterFallback: {
          title: task.playlet.title,
          summary: task.playlet.summary,
        },
      });
    } catch (error) {
      lastError = error;
      if (isNonRetryableBaiduNetdiskResourceError(error) || attempt === maxAttempts) break;
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }
  throw lastError;
}

async function runTask(
  basePage: Page,
  task: ClaimedBaiduDramaTask,
  options: BaiduDramaRuntimeOptions,
  setLastTask: (lastTask: NonNullable<BaiduDramaRuntimeStatus["lastTask"]>) => void,
) {
  log(
    options,
    `[baidu-drama] 任务开始：taskId=${task.accountTaskId}，剧名=${task.originalTitle}`,
    { accountTaskId: task.accountTaskId, title: task.originalTitle },
    "task",
  );
  setLastTask({
    accountTaskId: task.accountTaskId,
    originalTitle: task.originalTitle,
    status: "running",
    updatedAt: new Date().toISOString(),
  });
  const taskPage = await basePage.context().newPage();
  let baiduNetdiskResource: unknown;
  try {
    log(
      options,
      "[baidu-drama] 任务资源准备开始：检查百度网盘与本地剧集、封面文件",
      { accountTaskId: task.accountTaskId },
      "task",
    );
    baiduNetdiskResource = await ensureNetdiskResource(task, options);
    await prepareBaiduDramaResources(task, options);
    log(
      options,
      `[baidu-drama] 任务资源准备完成：横屏封面=${task.playlet.localLandscapeCoverFile ?? "未找到"}，` +
        `竖屏封面=${task.playlet.localPortraitCoverFile ?? "未找到"}`,
      {
        accountTaskId: task.accountTaskId,
        landscapeCoverFile: task.playlet.localLandscapeCoverFile,
        portraitCoverFile: task.playlet.localPortraitCoverFile,
      },
      "task",
    );
    await runPublishTaskWithPageRefreshRetry(taskPage, task, options);
    await reportBaiduDramaTaskSuccessApi({
      workerId: task.workerId,
      attemptCount: task.attemptCount,
      runtimeOptions: options,
      apiConfig: options.apiConfig,
      accountTaskId: task.accountTaskId,
      resultJson: { message: "提交成功" },
    });
    await options.cleanupBaiduNetdiskResourceAfterTaskSuccess?.(baiduNetdiskResource).catch(
      (error) => log(options, "[baidu-drama] 任务成功，但百度网盘剧目目录清理失败", { error }, "task"),
    );
    setLastTask({
      accountTaskId: task.accountTaskId,
      originalTitle: task.originalTitle,
      status: "succeeded",
      updatedAt: new Date().toISOString(),
    });
    log(
      options,
      `[baidu-drama] 任务成功：taskId=${task.accountTaskId}，剧名=${task.originalTitle}`,
      { accountTaskId: task.accountTaskId, title: task.originalTitle },
      "task",
    );
    return false;
  } catch (error) {
    const dailyPublishLimitReached = isBaiduDailyPublishLimitError(error);
    const message = formatAutomationErrorReport(error, {
      fallbackMessage: "百度任务提交失败，未获取到具体错误原因",
    });
    const stage = failStage(error);
    const diagnostics = await captureAutomationFailureDiagnostics({
      platform: "baidu-drama",
      error,
      page: taskPage,
      logFilePath: options.logFilePath,
      stage,
      task: { accountTaskId: task.accountTaskId, title: task.originalTitle },
    });
    await reportBaiduDramaTaskErrorApi({
      workerId: task.workerId,
      attemptCount: task.attemptCount,
      runtimeOptions: options,
      apiConfig: options.apiConfig,
      accountTaskId: task.accountTaskId,
      failStage: stage,
      errorMessage: message,
      resultJson: {},
    }).catch((reportError) => {
      warn(
        options,
        `[baidu-drama] 任务失败上报失败：${errorMessage(reportError)}`,
        { accountTaskId: task.accountTaskId, reportError },
        "task",
      );
    });
    setLastTask({
      accountTaskId: task.accountTaskId,
      originalTitle: task.originalTitle,
      status: "failed",
      errorMessage: message,
      updatedAt: new Date().toISOString(),
    });
    errorLog(
      options,
      `[baidu-drama] 任务失败：taskId=${task.accountTaskId}，阶段=${stage}，` +
        `剧名=${task.originalTitle}，错误=${message}`,
      {
        accountTaskId: task.accountTaskId,
        title: task.originalTitle,
        failStage: stage,
        diagnosticDir: diagnostics?.directory,
        error,
      },
      "task",
    );
    return dailyPublishLimitReached;
  } finally {
    releaseLocalMaterial(baiduNetdiskResource);
    if (!taskPage.isClosed()) await taskPage.close().catch(() => undefined);
  }
}

export async function startBaiduDramaRuntime(
  options: BaiduDramaRuntimeOptions = {},
): Promise<BaiduDramaRuntime> {
  const userDataDir =
    options.userDataDir ??
    path.resolve(process.cwd(), ".drama-runs/baidu-drama/auth/chromium-profile");
  await cleanupOldBaiduDramaLogFiles(options).catch(() => undefined);
  log(
    options,
    `[baidu-drama] 运行时启动：userDataDir=${userDataDir}，logFile=${options.logFilePath ?? "未配置"}`,
    { userDataDir, logFilePath: options.logFilePath },
  );
  await mkdir(userDataDir, { recursive: true });
  const context = await launchBaiduDramaBrowserContext(userDataDir, options);
  const page = context.pages()[0] ?? (await context.newPage());
  let running = true;
  let statusMessage = "正在打开页面并检查登录";
  let runtimeError: string | undefined;
  let lastTask: BaiduDramaRuntimeStatus["lastTask"];
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let wakePoll: (() => void) | null = null;
  let taskClaimResumeAt =
    options.taskClaimResumeAt && options.taskClaimResumeAt > Date.now()
      ? options.taskClaimResumeAt
      : null;

  const waitForNextPoll = async (delayMs = options.taskPollIntervalMs ?? 10_000) => {
    await new Promise<void>((resolve) => {
      wakePoll = resolve;
      pollTimer = setTimeout(resolve, Math.max(1_000, delayMs));
    });
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    wakePoll = null;
  };

  const pollLoop = async () => {
    while (running) {
      if (taskClaimResumeAt && taskClaimResumeAt > Date.now()) {
        statusMessage = `每日额度已用完，暂停领取至 ${new Date(taskClaimResumeAt).toLocaleString()}`;
        await waitForNextPoll(taskClaimResumeAt - Date.now());
        if (!running) break;
        taskClaimResumeAt = null;
        log(options, "[baidu-drama] 每日发布额度暂停已结束，恢复领取任务", undefined, "polling");
      }
      try {
        statusMessage = options.canClaimTask?.() === false ? "已暂停领取任务" : "正在检查待领取任务";
        const task = options.canClaimTask?.() === false ? null : await claimNextBaiduDramaTaskApi({
          runtimeOptions: options,
          apiConfig: options.apiConfig,
        });
        if (!running) break;
        runtimeError = undefined;
        if (task) {
          statusMessage = `正在处理：${task.originalTitle}`;
          const dailyPublishLimitReached = await runTask(page, task, options, (value) => {
            lastTask = value;
          });
          if (dailyPublishLimitReached) {
            taskClaimResumeAt = nextBaiduTaskClaimResumeAt();
            options.onTaskClaimPaused?.(taskClaimResumeAt);
            warn(
              options,
              `[baidu-drama] 今日发布额度已用完，当前账号暂停领取任务至 ` +
                `${new Date(taskClaimResumeAt).toLocaleString()}`,
              { taskClaimResumeAt },
              "polling",
            );
          }
          continue;
        }
        runtimeError = undefined;
        statusMessage = options.canClaimTask?.() === false ? "已暂停领取任务" : "暂无可领取任务，等待下次检查";
      } catch (error) {
        runtimeError = errorMessage(error);
        statusMessage = "领取任务失败，将自动重试";
        warn(options, `[baidu-drama] 任务轮询失败：${errorMessage(error)}`, { error }, "polling");
      }
      if (!running) break;
      await waitForNextPoll();
    }
  };
  context.on("close", () => {
    running = false;
    wakePoll?.();
  });
  // Register the browser immediately: manual login must not hold account controls.
  void (async () => {
    while (running) {
      try {
        await prepareBaiduDramaTaskPolling(page, context, options);
        if (!running) return;
        runtimeError = undefined;
        await pollLoop();
        return;
      } catch (error) {
        if (!running) return;
        runtimeError = errorMessage(error);
        statusMessage = "登录检查未完成，将保留浏览器并自动重试";
        errorLog(options, `[baidu-drama] ${statusMessage}：${runtimeError}`, { error });
        await flushBaiduDramaLogs(options);
        await waitForNextPoll();
      }
    }
  })();

  return {
    getStatus() {
      return {
        platform: "baidu-drama",
        running,
        statusMessage: baiduDramaLoginStateFromUrl(page.url()) === "login-required" ? "等待手动登录，登录后自动领取任务" : statusMessage,
        runtimeError,
        loginState: baiduDramaLoginStateFromUrl(page.url()),
        activeUrl: page.url(),
        createUrl: BAIDU_DRAMA_CREATE_URL,
        loginUrl: BAIDU_DRAMA_LOGIN_URL,
        userDataDir,
        taskClaimResumeAt: taskClaimResumeAt ?? undefined,
        lastTask,
      };
    },
    async stop() {
      running = false;
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = null;
      wakePoll?.();
      wakePoll = null;
      log(options, "[baidu-drama] 运行时停止", undefined, "runtime");
      await context.close().catch(() => undefined);
      await flushBaiduDramaLogs(options);
    },
  };
}
