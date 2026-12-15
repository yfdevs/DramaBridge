import { runWithTaobaoPageRecovery } from "./page-recovery.js";
import type { Page } from "playwright";
import { captureAutomationFailureDiagnostics, formatAutomationErrorReport } from "@dramabridge/automation-logging";
import { verifyTaobaoCollectionSession } from "../api/collection-list.js";
import { claimNextTaobaoDramaTaskApi, TaobaoApiBusinessError } from "../api/task.js";
import {
  TAOBAO_DRAMA_BATCH_PUBLISH_URL,
  TAOBAO_DRAMA_COLLECTION_CREATE_URL,
  TAOBAO_DRAMA_LOGIN_URL,
  TAOBAO_DRAMA_PLATFORM,
} from "../shared/constants.js";
import { cleanupOldLogFiles, errorLog, log, runWithLogContext } from "../shared/logger.js";
import type {
  ClaimedTaobaoDramaTask,
  TaobaoDramaAccount,
  TaobaoDramaRuntime,
  TaobaoDramaRuntimeOptions,
  TaobaoDramaRuntimeStatus,
  TaobaoDramaTaskFailStage,
} from "../shared/types.js";
import {
  launchTaobaoBrowserContext,
  saveTaobaoCredentialState,
  taobaoLoginStateFromUrl,
  waitForTaobaoPage,
} from "../automation/browser-session.js";
import { executeTaobaoClaimedTask, flushPendingTaobaoReports, recoverTaobaoExecutions } from "./task-execution.js";
import { runTaobaoPublishTask } from "../automation/publish-runner.js";

const sessionPauseReason = "淘宝合集会话复核失败，已暂停领单。请检查本账号登录状态，合集查询恢复后自动继续领单";

function errorMessage(error: unknown) { return error instanceof Error ? error.message : String(error); }

export function taobaoDownloadInfrastructurePauseReason(error: unknown): string | undefined {
  const message = errorMessage(error);
  if (/BAIDU_NETDISK_CLIENT_RESTART_REQUIRED|不是可用百度网盘 CDP|百度网盘 CDP 核心页面不可用|Error parsing .*@electron[\\/]remote[\\/]package\.json/i.test(message)) {
    return "百度网盘客户端下载组件或 CDP 连接不可用，已暂停领取新任务。请重启百度网盘为 CDP 模式，再重启淘宝服务";
  }
}

export function classifyTaobaoDramaFailStage(error: unknown): TaobaoDramaTaskFailStage {
  const message = errorMessage(error);
  if (/^TAOBAO_DRAMA_COLLECTION_CREATE_(REJECTED|RESULT_NOT_RECOGNIZED)/.test(message)) return "SUBMIT";
  if (/TAOBAO_DRAMA_CONTENT_TAG_|TAOBAO_DRAMA_VIDEO_DESCRIPTION_/.test(message)) return "FILL_FORM";
  if (/TAOBAO_COLLECTION_SESSION_RECOVERY_FAILED|FAIL_SYS_SESSION_EXPIRED|LOGIN|登录|校验/i.test(message)) return "LOGIN";
  if (/FIELD|TEXTBOX|SELECT|COLLECTION_FORM|CONTENT_TAG|字段|表单|内容标签/i.test(message)) return "FILL_FORM";
  // The task API has no DOWNLOAD stage. Treat source downloads as file preparation/upload failures.
  if (/网盘|下载|DOWNLOAD/i.test(message)) return "UPLOAD_FILE";
  if (/UPLOAD|FILE|VIDEO|COVER|素材|封面|视频/i.test(message)) return "UPLOAD_FILE";
  if (/SUBMIT|PUBLISH|CREATE_RESULT|发布|创建结果/i.test(message)) return "SUBMIT";
  if (/RESULT|RECOGNIZED|识别/i.test(message)) return "RECOGNIZE_RESULT";
  return "OTHER";
}

async function runTask(page: Page, task: ClaimedTaobaoDramaTask, options: TaobaoDramaRuntimeOptions, setLastTask: (task: TaobaoDramaRuntimeStatus["lastTask"]) => void, pauseClaims: (reason: string) => void, isRunning: () => boolean, onPage: (page: Page) => void) {
  let activePage = page;
  setLastTask({ accountTaskId: task.accountTaskId, originalTitle: task.originalTitle, status: "running", updatedAt: new Date().toISOString() });
  const store = options.executionStore!;
  const result = await executeTaobaoClaimedTask({
    store, task,
    publish: (checkpoint) => {
      const publish = () => runWithTaobaoPageRecovery({
      page,
      checkpoints: () => store.get(task.executionId)?.checkpoints ?? [],
      isRunning: () => isRunning() && !expired,
      onRecovered: (replacement, attempt) => {
        activePage = replacement;
        onPage(replacement);
        log(options, `[taobao-drama] 上传页面已关闭，自动重新打开（${attempt}/3），重新核对合集并继续补传`, { taskId: task.accountTaskId });
      },
      publish: (currentPage) => runWithLogContext(
        { taskId: String(task.accountTaskId), title: task.originalTitle },
        () => runTaobaoPublishTask(currentPage, currentPage.context(), task, { ...options, onSubmitCheckpoint: value => { options.taskWatchdog?.assertActive(task.accountTaskId, task.workerId, task.attemptCount); checkpoint(value); } }),
      ),
    });
      let expired = false;
      return options.taskWatchdog ? options.taskWatchdog.run({
        taskId: task.accountTaskId, accountId: options.accountId!, workerId: task.workerId,
        attemptCount: task.attemptCount, apiBaseUrl: options.apiConfig!.baseUrl,
      }, publish, async () => { expired = true; await activePage.close().catch(() => undefined); }) : publish();
    },
    resultJson: () => ({ activeUrl: activePage.url(), accountId: task.accountId, accountName: task.accountName }),
    async failure(error) {
      const pauseReason = errorMessage(error).includes("TAOBAO_DRAMA_COST_MATERIAL_SESSION_EXPIRED")
        ? "成本材料上传签名会话未恢复，已暂停本账号领单。请确认淘宝账号登录后重启该账号服务"
        : errorMessage(error).includes("TAOBAO_COLLECTION_SESSION_RECOVERY_FAILED")
        ? sessionPauseReason : taobaoDownloadInfrastructurePauseReason(error);
      if (pauseReason) pauseClaims(pauseReason);
      const message = formatAutomationErrorReport(error, { fallbackMessage: "淘宝短剧任务提交失败，未获取到具体错误原因" });
      const stage = classifyTaobaoDramaFailStage(error);
      const diagnostics = await captureAutomationFailureDiagnostics({
        platform: "taobao-drama", error, page: activePage, logFilePath: options.logFilePath, stage,
        task: { accountTaskId: task.accountTaskId, title: task.originalTitle },
      });
      errorLog(options, message, { error, failStage: stage, taskId: task.accountTaskId, title: task.originalTitle,
        activeUrl: activePage.url(), diagnosticDir: diagnostics?.directory, diagnosticRecord: diagnostics?.recordFile,
        screenshotFile: diagnostics?.screenshotFile });
      return { stage, message };
    },
  });
  if (result.expired) {
    setLastTask(undefined);
    log(options, "[taobao-drama] 已停止旧任务，交由巡检核对并重置");
    return "expired";
  }
  await flushPendingTaobaoReports({ store, apiBaseUrl: options.apiConfig!.baseUrl, accountId: options.accountId!,
    onError: (message) => errorLog(options, `[taobao-drama] ${message}`) });
  const record = store.get(result.record.id)!;
  const review = record.phase === "review-required" || record.phase === "report-blocked";
  const succeeded = record.report?.success === true;
  setLastTask({ accountTaskId: task.accountTaskId, originalTitle: task.originalTitle,
    status: review ? "review-required" : record.phase === "report-pending" ? "report-pending" : succeeded ? "succeeded" : "failed",
    errorMessage: record.errorMessage, updatedAt: record.updatedAt });
  if (review) errorLog(options, `[taobao-drama] ${record.errorMessage}`);
  if (succeeded && record.phase === "reported") {
    await options.cleanupBaiduNetdiskResourceAfterTaskSuccess?.(result.value).catch((error) =>
      errorLog(options, `[taobao-drama] 任务成功，但百度网盘剧目目录清理失败：${errorMessage(error)}`));
  }
  return review ? "retain" : succeeded ? "success" : "failure";
}

export async function startTaobaoDramaRuntime(options: TaobaoDramaRuntimeOptions = {}): Promise<TaobaoDramaRuntime> {
  if (!options.userDataDir) throw new Error("TAOBAO_DRAMA_USER_DATA_DIR_REQUIRED");
  if (!options.apiConfig?.baseUrl.trim()) throw new Error("TAOBAO_DRAMA_API_BASE_URL_REQUIRED");
  if (!options.accountId?.trim()) throw new Error("TAOBAO_DRAMA_ACCOUNT_ID_REQUIRED");
  if (!options.workerId?.trim()) throw new Error("TAOBAO_DRAMA_WORKER_ID_REQUIRED");
  if (!options.executionStore) throw new Error("TAOBAO_DRAMA_EXECUTION_STORE_REQUIRED");
  const executionStore = options.executionStore;
  recoverTaobaoExecutions(executionStore, options.apiConfig.baseUrl, options.accountId);
  await cleanupOldLogFiles(options);
  const account: TaobaoDramaAccount = {
    id: 0, accountId: options.accountId, accountName: options.accountName?.trim() || options.accountId,
  };
  let running = true;
  let claimPausedReason: string | undefined;
  let lastTask: TaobaoDramaRuntimeStatus["lastTask"];
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let wake: (() => void) | null = null;
  const context = await launchTaobaoBrowserContext(options.userDataDir, options);
  const homePage = context.pages()[0] ?? await context.newPage();
  context.on("close", () => { running = false; wake?.(); });
  try {
    await waitForTaobaoPage(homePage, "home", options);
    await saveTaobaoCredentialState(context, options).catch(() => undefined);
  } catch (error) {
    await context.close().catch(() => undefined);
    throw error;
  }

  const waitPoll = () => new Promise<void>((resolve) => {
    wake = resolve;
    pollTimer = setTimeout(resolve, Math.max(1_000, options.taskPollIntervalMs ?? 10_000));
  }).finally(() => {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    wake = null;
  });

  let reusableTaskPage: Page | undefined;
  const loop = (async () => {
    while (running && !homePage.isClosed()) {
      try {
        await flushPendingTaobaoReports({ store: executionStore, apiBaseUrl: options.apiConfig!.baseUrl, accountId: account.accountId,
          onError: (message) => errorLog(options, `[taobao-drama] ${message}`) });
        if (claimPausedReason === sessionPauseReason) {
          await verifyTaobaoCollectionSession(context);
          claimPausedReason = undefined;
          log(options, "[taobao-drama] 原合集查询复核成功，恢复本账号领单");
        }
        if (claimPausedReason) { await waitPoll(); continue; }
        const task = options.canClaimTask?.() === false ? null : await claimNextTaobaoDramaTaskApi({ apiBaseUrl: options.apiConfig!.baseUrl, account,
          workerId: options.workerId!, executionStore, runtimeOptions: options });
        if (task) {
          let taskPage = reusableTaskPage && !reusableTaskPage.isClosed() ? reusableTaskPage : await context.newPage();
          reusableTaskPage = undefined;
          log(options, "[taobao-drama] 已领取任务，在任务标签页执行", { accountTaskId: task.accountTaskId });
          const outcome = await runTask(taskPage, task, options, (value) => { lastTask = value; }, (reason) => {
            claimPausedReason = reason;
            errorLog(options, `[taobao-drama] ${reason}`);
          }, () => running, (replacement) => { taskPage = replacement; });
          if (!taskPage.isClosed() && outcome === "success") {
            // Submission verification and the >=10s settle period have finished.
            // Keep the tab visible and reuse it for the next task.
            reusableTaskPage = taskPage;
          } else if (!taskPage.isClosed() && outcome === "failure" && (options.closeFailedTaskPages === true || executionStore.get(task.executionId)?.report?.errorMessage?.includes("TAOBAO_DRAMA_COLLECTION_FORM_INVALID"))) {
            await taskPage.close().catch(() => undefined);
          } else if (!taskPage.isClosed() && outcome !== "expired") {
            log(options, "[taobao-drama] 已保留失败任务页面供排查", { accountTaskId: task.accountTaskId, activeUrl: taskPage.url() });
          }
        } else {
          log(options, "[taobao-drama] 暂无可领取任务");
        }
      } catch (error) {
        if (error instanceof TaobaoApiBusinessError) {
          claimPausedReason = `后台拒绝领取，已暂停领取，请处理后重启服务：${error.businessMessage}`;
        }
        errorLog(options, `[taobao-drama] ${claimPausedReason || `任务轮询失败：${errorMessage(error)}`}`);
      }
      if (running && !homePage.isClosed()) await waitPoll();
    }
  })();
  void loop.catch((error) => { running = false; errorLog(options, `[taobao-drama] 账号任务循环已停止：${errorMessage(error)}`); });

  return {
    getStatus() {
      const pages = context.pages().filter((item) => !item.isClosed());
      const activePage = pages[pages.length - 1] ?? homePage;
      return {
        platform: TAOBAO_DRAMA_PLATFORM, running, loginState: taobaoLoginStateFromUrl(activePage.url()),
        activeUrl: activePage.url(), collectionCreateUrl: TAOBAO_DRAMA_COLLECTION_CREATE_URL,
        batchPublishUrl: TAOBAO_DRAMA_BATCH_PUBLISH_URL, loginUrl: TAOBAO_DRAMA_LOGIN_URL,
        userDataDir: options.userDataDir!, accountProfileName: options.accountProfileName, workerId: options.workerId, claimPausedReason, lastTask,
      };
    },
    async stop() {
      running = false;
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = null;
      wake?.();
      await saveTaobaoCredentialState(context, options).catch(() => undefined);
      await context.close(); await loop.catch(() => undefined);
      recoverTaobaoExecutions(executionStore, options.apiConfig!.baseUrl, account.accountId);
      log(options, "[taobao-drama] 运行时已停止");
    },
  };
}
