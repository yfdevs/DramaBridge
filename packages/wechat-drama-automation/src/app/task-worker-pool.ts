import { releaseLocalMaterial } from "@dramabridge/media-assets";
import { withTaskFailureDiagnostics, isStaleTaskError, type TaskWatchdog } from "@dramabridge/automation-logging";
import {
  findLocalEpisodeVideos,
  findOwnershipProjectProofFiles,
  isNonRetryableBaiduNetdiskResourceError,
  prepareEpisodeVideos,
  VideoTranscodeQueue,
  type VideoSizePolicy,
} from "@dramabridge/media-assets";
import PQueue from "p-queue";
import type { MaterialWorker } from "./material-worker.js";
import {
  normalizeClaimedTaskConfig,
  resolveRunCachePath,
  type ServiceConfig,
} from "../shared/config.js";
import { createLogger, runWithLogContext } from "../shared/logger.js";
import { validateLocalEpisodeVideos } from "../shared/local-episode-videos.js";
import {
  claimNextTaskForVideoAccountApi,
  reportClaimedTaskErrorApi,
  reportClaimedTaskSuccessApi,
} from "../api/task.js";
import type { VideoAccount } from "../api/video-accounts.js";
import { BrowserContextManager } from "../automation/browser-context-manager.js";
import { TaskService } from "./task-service.js";
import { classifyError, ErrorType, inferRpaFailStage } from "../shared/errors.js";
import { getWechatVideoRuntimeSettings } from "../shared/runtime-settings.js";
import { integerSetting } from "../shared/settings-value.js";
import type { CleanupBaiduNetdiskResource, EnsureBaiduNetdiskResource } from "./runtime.js";
import {
  getWechatOwnershipRequirements,
  prepareWechatProductionProofMaterials,
} from "../shared/production-proof-materials.js";
import { prepareWechatPosterMaterials } from "../shared/poster-materials.js";
import {
  prepareWechatAiProductionProofMaterials,
} from "../shared/ai-production-proof-materials.js";
import { prepareWechatImageUploadMaterials } from "../shared/image-materials.js";

const logger = createLogger("worker");
const claimErrorDelayMs = 10000;
const loginRequiredDelayMs = 30 * 60_000;
const baiduNetdiskDownloadRetryDelayMs = 5000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function episodeVideoSizePolicy(
  settings = getWechatVideoRuntimeSettings(),
): VideoSizePolicy {
  return {
    maxFileBytes:
      Math.max(1, integerSetting(settings.episodeVideoMaxFileMegabytes, 490)) * 1_000_000,
    targetFileBytes:
      Math.max(1, integerSetting(settings.episodeVideoTargetFileMegabytes, 480)) * 1_000_000,
    audioBitrateKbps: 128,
    minimumVideoBitrateKbps: 4_000,
    targetVideoBitrateKbps: 4_500,
    threadsPerJob: Math.max(1, integerSetting(settings.videoTranscodeThreadsPerJob, 2)),
  };
}

interface AccountWorkerControl {
  videoAccount: VideoAccount;
  stopped: boolean;
  promise: Promise<void>;
  abortController: AbortController;
  activeAccountTaskIds: Set<number>;
}

type ClaimedTask = NonNullable<Awaited<ReturnType<typeof claimNextTaskForVideoAccountApi>>>;

type PreparedClaimedTask = {
  playletConfig: ReturnType<typeof normalizeClaimedTaskConfig>;
  baiduNetdiskResource?: unknown;
  episodeVideos: Array<{
    index: number;
    title: string;
    file: string;
    sourceFile: string;
    originalSize: number;
    outputSize: number;
    transcoded: boolean;
    cacheKey: string;
  }>;
};

export class TaskWorkerPool {
  private stopped = true;
  private readonly accountWorkersByVideoAccountId = new Map<string, AccountWorkerControl>();
  private readonly publishQueuesByVideoAccountId = new Map<string, PQueue>();
  private readonly materialPreparationQueue: PQueue;
  private readonly videoTranscodeQueue: VideoTranscodeQueue;

  constructor(
    private readonly serviceConfig: ServiceConfig,
    private readonly browserContexts: BrowserContextManager,
    private readonly taskService: TaskService,
    private readonly ensureBaiduNetdiskResource?: EnsureBaiduNetdiskResource,
    private readonly ownershipAiClient?: NonNullable<Parameters<typeof findOwnershipProjectProofFiles>[0]["aiClient"]>,
    private readonly cleanupBaiduNetdiskResourceAfterTaskSuccess?: CleanupBaiduNetdiskResource,
    private readonly classifyOwnershipLocally?: Parameters<typeof findOwnershipProjectProofFiles>[0]["classifyLocally"],
    private readonly taskWatchdog?: TaskWatchdog,
    private readonly canClaimTask: (id: string) => boolean = () => true,
    private readonly materialWorker?: MaterialWorker,
  ) {
    const settings = getWechatVideoRuntimeSettings();
    this.materialPreparationQueue = new PQueue({
      concurrency: Math.max(1, integerSetting(settings.materialPreparationConcurrency, 3)),
    });
    this.videoTranscodeQueue = new VideoTranscodeQueue({
      concurrency: Math.max(1, integerSetting(settings.videoTranscodeConcurrency, 2)),
      onLog: (message) => logger.info(message),
    });
  }

  start(): void {
    if (!this.stopped) return;

    this.stopped = false;

    for (const videoAccount of this.serviceConfig.videoAccounts) {
      this.addAccountWorker(videoAccount);
    }
  }

  stop(): void {
    this.stopped = true;
    for (const worker of this.accountWorkersByVideoAccountId.values()) {
      worker.stopped = true;
      worker.abortController.abort();
    }
  }

  syncVideoAccounts(videoAccounts: VideoAccount[]): void {
    const nextAccountIds = new Set(videoAccounts.map((account) => account.id));

    for (const [videoAccountId, worker] of this.accountWorkersByVideoAccountId) {
      if (!nextAccountIds.has(videoAccountId)) {
        worker.stopped = true;
        worker.abortController.abort();
        logger.info("stopping removed worker", {
          videoAccountId,
          videoAccountName: worker.videoAccount.name,
        });
      }
    }

    for (const videoAccount of videoAccounts) {
      this.addAccountWorker(videoAccount);
    }
  }

  private addAccountWorker(videoAccount: VideoAccount): void {
    const existingWorker = this.accountWorkersByVideoAccountId.get(videoAccount.id);
    if (existingWorker) {
      existingWorker.videoAccount = videoAccount;
      if (existingWorker.stopped && !this.stopped) {
        logger.info("waiting for stopped worker before restarting", {
          videoAccountId: videoAccount.id,
          videoAccountName: videoAccount.name,
        });
        void existingWorker.promise.finally(() => {
          if (!this.stopped && !this.accountWorkersByVideoAccountId.has(videoAccount.id)) {
            this.addAccountWorker(videoAccount);
          }
        });
      }
      return;
    }

    if (this.stopped) return;

    const worker: AccountWorkerControl = {
      videoAccount,
      stopped: false,
      promise: Promise.resolve(),
      abortController: new AbortController(),
      activeAccountTaskIds: new Set(),
    };
    worker.promise = this.runAccountWorker(worker).finally(() => {
      if (this.accountWorkersByVideoAccountId.get(videoAccount.id) === worker) {
        this.accountWorkersByVideoAccountId.delete(videoAccount.id);
      }
    });
    this.accountWorkersByVideoAccountId.set(videoAccount.id, worker);
  }

  private async runAccountWorker(worker: AccountWorkerControl): Promise<void> {
    return runWithLogContext({
      videoAccountId: worker.videoAccount.id,
      videoAccountName: worker.videoAccount.name,
    }, async () => {
      const videoAccountId = worker.videoAccount.id;
      if (this.materialWorker) {
        return this.materialWorker.run(videoAccountId, worker.abortController.signal,
          () => this.canClaimTask(videoAccountId), this.serviceConfig.worker.slowEmptyClaimDelayMs);
      }
      const inFlightTasks = new Set<Promise<void>>();
      const prefetchLimit = Math.max(
        1,
        integerSetting(getWechatVideoRuntimeSettings().taskPrefetchPerAccount, 2),
      );
      let consecutiveEmptyClaims = 0;
      let nextLoginCheckAt = 0;
      logger.info("worker started", { videoAccountId, prefetchLimit });

      while (!this.stopped && !worker.stopped) {
        if (!this.canClaimTask(videoAccountId)) { await sleep(1000); continue; }
        if (inFlightTasks.size >= prefetchLimit) {
          await Promise.race(inFlightTasks);
          continue;
        }

        const videoAccount = worker.videoAccount;
        const reservation = this.taskService.tryReserveChannel(videoAccountId, "worker-claim");
        if (!reservation) {
          await sleep(1000);
          continue;
        }

        try {
          if (Date.now() >= nextLoginCheckAt) {
            const loggedIn = await this.browserContexts.refreshLoginStateInTemporaryPage(
              videoAccountId,
              this.serviceConfig.idlePageRefresh.timeoutMs,
            );
            if (!loggedIn) {
              reservation.release();
              logger.info("skip claim, login required", {
                videoAccountId,
                videoAccountName: videoAccount.name,
                loginWaitTimeoutMs: loginRequiredDelayMs,
              });
              await this.browserContexts.waitForAuthenticatedSession(
                videoAccountId,
                loginRequiredDelayMs,
              );
              continue;
            }
            nextLoginCheckAt = Date.now() + loginRequiredDelayMs;
          }

          logger.info("claiming task", {
            videoAccountId,
            videoAccountName: videoAccount.name,
            inFlightCount: inFlightTasks.size,
            prefetchLimit,
          });
          const claimedAccountTask = !this.canClaimTask(videoAccountId) ? null : await claimNextTaskForVideoAccountApi(videoAccount, {
            excludedAccountTaskIds: worker.activeAccountTaskIds,
          });
          if (!claimedAccountTask) {
            consecutiveEmptyClaims += 1;
            const retryDelayMs = consecutiveEmptyClaims >= this.serviceConfig.worker.slowEmptyClaimThreshold
              ? this.serviceConfig.worker.slowEmptyClaimDelayMs
              : this.serviceConfig.worker.emptyClaimDelayMs;
            reservation.release();
            await sleep(retryDelayMs);
            continue;
          }

          consecutiveEmptyClaims = 0;
          reservation.release();
          if (worker.activeAccountTaskIds.has(claimedAccountTask.accountTaskId)) {
            logger.warn("skip duplicate claimed account task", {
              accountTaskId: claimedAccountTask.accountTaskId,
              videoAccountId,
              videoAccountName: videoAccount.name,
              activeAccountTaskIds: Array.from(worker.activeAccountTaskIds),
            });
            await sleep(1000);
            continue;
          }
          worker.activeAccountTaskIds.add(claimedAccountTask.accountTaskId);
          logger.info("registered active account task", {
            accountTaskId: claimedAccountTask.accountTaskId,
            videoAccountId,
            activeAccountTaskCount: worker.activeAccountTaskIds.size,
          });
          const releaseActiveAccountTask = () => {
            worker.activeAccountTaskIds.delete(claimedAccountTask.accountTaskId);
            logger.info("released active account task", {
              accountTaskId: claimedAccountTask.accountTaskId,
              videoAccountId,
              activeAccountTaskCount: worker.activeAccountTaskIds.size,
            });
          };
          let lifecycle: Promise<void>;
          try {
            lifecycle = this.enqueueClaimedTask(worker, claimedAccountTask);
          } catch (error) {
            releaseActiveAccountTask();
            throw error;
          }
          inFlightTasks.add(lifecycle);
          void lifecycle.then(
            () => {
              inFlightTasks.delete(lifecycle);
              releaseActiveAccountTask();
            },
            () => {
              inFlightTasks.delete(lifecycle);
              releaseActiveAccountTask();
            },
          );
        } catch (error) {
          reservation.release();
          const errorInfo = classifyError(error, ErrorType.TaskClaim);
          logger.error("claim loop error", {
            videoAccountId,
            errorType: errorInfo.type,
            errorMessage: errorInfo.message,
          });
          await sleep(claimErrorDelayMs);
        }
      }

      await Promise.allSettled(inFlightTasks);
      logger.info("worker stopped", { videoAccountId });
    });
  }

  private getPublishQueue(videoAccountId: string) {
    let queue = this.publishQueuesByVideoAccountId.get(videoAccountId);
    if (!queue) {
      queue = new PQueue({ concurrency: 1 });
      this.publishQueuesByVideoAccountId.set(videoAccountId, queue);
    }
    return queue;
  }

  private enqueueClaimedTask(worker: AccountWorkerControl, claimedAccountTask: ClaimedTask) {
    const abort = new AbortController();
    const signal = AbortSignal.any([worker.abortController.signal, abort.signal]);
    const execute = () => runWithLogContext({ accountTaskId: claimedAccountTask.accountTaskId, videoAccountId: worker.videoAccount.id }, () => this.enqueueClaimedTaskWork(worker, claimedAccountTask, signal));
    const work = this.taskWatchdog ? this.taskWatchdog.run({
      taskId: claimedAccountTask.accountTaskId, accountId: worker.videoAccount.id,
      workerId: claimedAccountTask.workerId, attemptCount: claimedAccountTask.attemptCount,
      apiBaseUrl: getWechatVideoRuntimeSettings().apiBaseUrl,
    }, execute, async () => { abort.abort(new Error("STALE_TASK_NO_PROGRESS")); this.taskService.cancelClaimedTask(claimedAccountTask.accountTaskId); }) : execute();
    return work.catch(async error => {
      if (isStaleTaskError(error)) return;
      await this.handleClaimedTaskFailure(worker, claimedAccountTask, error);
    });
  }

  private enqueueClaimedTaskWork(worker: AccountWorkerControl, claimedAccountTask: ClaimedTask, signal: AbortSignal) {
    const videoAccount = worker.videoAccount;
    const videoAccountId = videoAccount.id;
    let baiduNetdiskResource: unknown;
    const preparation = this.materialPreparationQueue.add(
      async () => {
        const playletConfig = normalizeClaimedTaskConfig(claimedAccountTask);
        baiduNetdiskResource = await this.ensureBaiduNetdiskResourceReady(
          videoAccount,
          claimedAccountTask,
          playletConfig,
          signal,
        );
        await validateLocalEpisodeVideos(playletConfig);
        await prepareWechatPosterMaterials(playletConfig);
        const productionProofFiles = await prepareWechatProductionProofMaterials(
          playletConfig,
          this.ownershipAiClient,
          (progress) => logger.info("ownership screenshot classified", {
            accountTaskId: claimedAccountTask.accountTaskId,
            videoAccountId,
            ...progress,
          }),
          this.classifyOwnershipLocally,
        );
        const aiProductionProofFiles = await prepareWechatAiProductionProofMaterials(
          playletConfig, productionProofFiles.map(file => ({ file })),
        );
        await prepareWechatImageUploadMaterials({
          config: playletConfig,
          outputDir: resolveRunCachePath(
            "image-compressions",
            String(claimedAccountTask.accountTaskId),
          ),
          onLog: (message) => logger.info(message, {
            accountTaskId: claimedAccountTask.accountTaskId,
            videoAccountId,
          }),
        });
        logger.info("all task materials ready", {
          accountTaskId: claimedAccountTask.accountTaskId,
          videoAccountId,
          aiProductionProofFiles,
          productionProofFiles,
        });
        return playletConfig;
      },
      {
        id: `materials:${claimedAccountTask.accountTaskId}`,
        signal: signal,
      },
    ).then(async (playletConfig): Promise<PreparedClaimedTask> => {
      const settings = getWechatVideoRuntimeSettings();
      const policy = episodeVideoSizePolicy(settings);
      const cacheRootDir = resolveRunCachePath("video-transcodes");
      const episodes = await findLocalEpisodeVideos({
        localEpisodeVideoRoot: settings.localEpisodeVideoRoot,
        resourceName: playletConfig.originalTitle,
      });
      const episodeVideos = await prepareEpisodeVideos({
        episodes,
        queue: this.videoTranscodeQueue,
        cacheRootDir,
        policy,
        replaceSource: true,
        signal: signal,
        onLog: (message) => logger.info(message, {
          accountTaskId: claimedAccountTask.accountTaskId,
          videoAccountId,
        }),
      });
      logger.info("episode videos prepared", {
        accountTaskId: claimedAccountTask.accountTaskId,
        videoAccountId,
        episodeCount: episodeVideos.length,
        transcodedCount: episodeVideos.filter((episode) => episode.transcoded).length,
      });
      return { playletConfig, episodeVideos, baiduNetdiskResource };
    });

    const lifecycle = this.getPublishQueue(videoAccountId).add(
      async () => {
        const prepared = await preparation;
        this.taskWatchdog?.assertActive(claimedAccountTask.accountTaskId, claimedAccountTask.workerId, claimedAccountTask.attemptCount);
        await this.publishPreparedTask(worker, claimedAccountTask, prepared, signal);
      },
      {
        id: `publish:${claimedAccountTask.accountTaskId}`,
        signal: signal,
      },
    ) as Promise<void>;

    return lifecycle.finally(async () => {
      await preparation.catch(() => undefined);
      releaseLocalMaterial(baiduNetdiskResource);
    });
  }

  private async reserveChannelForPublish(worker: AccountWorkerControl, signal = worker.abortController.signal) {
    while (!this.stopped && !worker.stopped && !signal.aborted) {
      const reservation = this.taskService.tryReserveChannel(worker.videoAccount.id, "worker-publish");
      if (reservation) return reservation;
      await sleep(1000);
    }
    throw Object.assign(new Error("微信任务准备完成后服务已停止"), {
      errorType: ErrorType.Interrupted,
    });
  }

  private async publishPreparedTask(
    worker: AccountWorkerControl,
    claimedAccountTask: ClaimedTask,
    prepared: PreparedClaimedTask,
    signal: AbortSignal,
  ) {
    const videoAccount = worker.videoAccount;
    const reservation = await this.reserveChannelForPublish(worker, signal);
    try {
      this.taskWatchdog?.assertActive(claimedAccountTask.accountTaskId, claimedAccountTask.workerId, claimedAccountTask.attemptCount);
      const { taskRecord, taskFinished } = await this.taskService.createTaskFromClaim(
        videoAccount.id,
        claimedAccountTask,
        prepared.playletConfig,
        reservation,
        prepared.episodeVideos,
      );
      reservation.release();
      logger.info("prepared task entered publish stage", {
        accountTaskId: claimedAccountTask.accountTaskId,
        videoAccountId: taskRecord.channelId,
        originalTitle: claimedAccountTask.originalTitle,
      });
      await taskFinished;
      this.taskWatchdog?.assertActive(claimedAccountTask.accountTaskId, claimedAccountTask.workerId, claimedAccountTask.attemptCount);
      await reportClaimedTaskSuccessApi({
        workerId: claimedAccountTask.workerId,
        attemptCount: claimedAccountTask.attemptCount,
        accountTaskId: claimedAccountTask.accountTaskId,
      });
      await this.cleanupBaiduNetdiskResourceAfterTaskSuccess?.(prepared.baiduNetdiskResource)
        .catch((error) => logger.warn("task succeeded but baidu netdisk cleanup failed", {
          accountTaskId: claimedAccountTask.accountTaskId,
          error,
        }));
    } finally {
      reservation.release();
    }
  }

  private async handleClaimedTaskFailure(
    worker: AccountWorkerControl,
    claimedAccountTask: ClaimedTask,
    error: unknown,
  ) {
    const errorInfo = classifyError(error, ErrorType.TaskExecution);
    const videoAccount = worker.videoAccount;
    if (
      errorInfo.type === ErrorType.Interrupted
      || this.stopped
      || worker.stopped
      || worker.abortController.signal.aborted
    ) {
      logger.warn("task interrupted, skip failure callback", {
        accountTaskId: claimedAccountTask.accountTaskId,
        videoAccountId: videoAccount.id,
        errorMessage: errorInfo.message,
      });
      return;
    }

    const failStage = inferRpaFailStage(errorInfo.type, errorInfo.failStage);
    await reportClaimedTaskErrorApi({
      workerId: claimedAccountTask.workerId,
      attemptCount: claimedAccountTask.attemptCount,
      accountTaskId: claimedAccountTask.accountTaskId,
      dramaId: claimedAccountTask.dramaId,
      failStage,
      resultJson: { errorType: errorInfo.type },
      videoAccountId: videoAccount.id,
      errorMessage: withTaskFailureDiagnostics(errorInfo.message, error, failStage),
    });
    logger.error("task failed, pipeline continues", {
      accountTaskId: claimedAccountTask.accountTaskId,
      videoAccountId: videoAccount.id,
      errorType: errorInfo.type,
      errorMessage: errorInfo.message,
    });
  }

  private async ensureBaiduNetdiskResourceReady(
    videoAccount: VideoAccount,
    claimedAccountTask: NonNullable<Awaited<ReturnType<typeof claimNextTaskForVideoAccountApi>>>,
    playletConfig: ReturnType<typeof normalizeClaimedTaskConfig>,
    signal: AbortSignal,
  ): Promise<unknown> {

    const baiduPanResourceLink = stringValue(claimedAccountTask.playlet.baiduPanResourceLink);
    if (!baiduPanResourceLink) return;

    if (!this.ensureBaiduNetdiskResource) {
      throw new Error("任务包含百度网盘资源链接，但当前运行时未接入百度网盘下载能力");
    }

    logger.info("ensure baidu netdisk resource before task", {
      accountTaskId: claimedAccountTask.accountTaskId,
      originalTitle: claimedAccountTask.originalTitle,
      baiduPanResourceLink,
    });

    const settings = getWechatVideoRuntimeSettings();
    const retryAttempts = integerSetting(settings.baiduNetdiskDownloadRetryAttempts, 3);
    const maxAttempts = retryAttempts + 1;
    const videoPolicy = episodeVideoSizePolicy(settings);
    const videoTranscodeCacheRootDir = resolveRunCachePath("video-transcodes");
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        logger.info("baidu netdisk resource attempt", {
          accountTaskId: claimedAccountTask.accountTaskId,
          originalTitle: claimedAccountTask.originalTitle,
          attempt,
          maxAttempts,
        });

        const resource = await this.ensureBaiduNetdiskResource({
          shareText: baiduPanResourceLink,
          resourceName: claimedAccountTask.originalTitle,
          localEpisodeVideoRoot: settings.localEpisodeVideoRoot,
          episodeCount: playletConfig.playlet.episodeCount,
          discoverProofs: "ownership",
          requiredOwnership: getWechatOwnershipRequirements(),
          requiredPosterImages: 1,
          posterFallback: {
            title: playletConfig.playlet.name,
            summary: playletConfig.playlet.summary,
          },
          onStableEpisodeFiles: (files) => {
            this.taskWatchdog?.progress(claimedAccountTask.accountTaskId, JSON.stringify(files.map(file => [file.index, file.size])));
            for (const file of files) {
              if (file.size <= videoPolicy.maxFileBytes) continue;
              logger.info("download scan queued oversized episode video", {
                accountTaskId: claimedAccountTask.accountTaskId,
                videoAccountId: videoAccount.id,
                episodeIndex: file.index,
                file: file.file,
                size: file.size,
                maxFileBytes: videoPolicy.maxFileBytes,
              });
              void this.videoTranscodeQueue.add({
                inputFile: file.file,
                cacheRootDir: videoTranscodeCacheRootDir,
                policy: videoPolicy,
                replaceSource: true,
                signal,
                onLog: (message) => logger.info(message, {
                  accountTaskId: claimedAccountTask.accountTaskId,
                  videoAccountId: videoAccount.id,
                  episodeIndex: file.index,
                }),
              }).catch((error) => {
                logger.error("download-time episode transcode failed; final preparation will retry", {
                  accountTaskId: claimedAccountTask.accountTaskId,
                  videoAccountId: videoAccount.id,
                  episodeIndex: file.index,
                  errorMessage: error instanceof Error ? error.message : String(error),
                });
              });
            }
          },
        });

        logger.info("baidu netdisk resource ready", {
          accountTaskId: claimedAccountTask.accountTaskId,
          originalTitle: claimedAccountTask.originalTitle,
          attempt,
        });
        return resource;
      } catch (error) {
        lastError = error;
        const errorMessage = error instanceof Error ? error.message : String(error);
        const nonRetryable = isNonRetryableBaiduNetdiskResourceError(error);

        if (nonRetryable || attempt >= maxAttempts) {
          logger.error(nonRetryable ? "baidu netdisk resource failed without retry" : "baidu netdisk resource failed after retries", {
            accountTaskId: claimedAccountTask.accountTaskId,
            originalTitle: claimedAccountTask.originalTitle,
            attempt,
            maxAttempts,
            nonRetryable,
            errorMessage,
          });
          break;
        }

        logger.warn("baidu netdisk resource failed, retry", {
          accountTaskId: claimedAccountTask.accountTaskId,
          originalTitle: claimedAccountTask.originalTitle,
          attempt,
          nextAttempt: attempt + 1,
          maxAttempts,
          retryDelayMs: baiduNetdiskDownloadRetryDelayMs,
          errorMessage,
        });
        await sleep(baiduNetdiskDownloadRetryDelayMs);
      }
    }

    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

}

function stringValue(value: unknown) {
  return typeof value === "string" ? value.trim() : "";
}
