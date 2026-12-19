import { accountProfilePaths, runPaths } from "@dramabridge/file-utils";
import { separateVideos, assertUploadBitrate } from "@dramabridge/video-separation"
import { releaseLocalMaterial } from "@dramabridge/media-assets"
import { BrowserWindow } from "electron"
import { emitIpcEvent, trpcIpc as ipcMain } from "../../ipc"
import { prepareDirectUploadTasks, type DirectUploadCreateInput } from "./direct-upload-input"
import path from "node:path"
import { fileURLToPath } from "node:url"

import type {
  WechatMiniProgramDirectUploadRuntime,
  WechatMiniProgramRuntimeSettings,
  WechatMiniProgramPortalAccount,
} from "@dramabridge/wechat-miniprogram-drama-automation"
import { ensureBaiduNetdiskShareDownloaded } from "../baidu-netdisk"
import { createElectronPlatformLogger } from "../../platform-logger"
import {
  configureNativeChildWindow,
  platformWindowIconPath,
  resolveFromAppRoot,
} from "../shared"
import { WechatMiniProgramDirectUploadTaskRepository } from "../../storage/wechat-miniprogram-drama/direct-upload-repository"
import type { WechatMiniProgramDirectUploadTask } from "../../storage/wechat-miniprogram-drama/direct-upload-types"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const directUploadWindowMode = "wechat-miniprogram-baidu-upload"
const directUploadWindowTitle = "视频集合上传"

function taskInterruptionError(message: string): Error {
  const error = new Error(message)
  error.name = "AbortError"
  return error
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : taskInterruptionError("任务已终止"),
    )
  }

  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(
      signal.reason instanceof Error ? signal.reason : taskInterruptionError("任务已终止"),
    )
    signal.addEventListener("abort", onAbort, { once: true })
    void promise.then(resolve, reject).finally(() => {
      signal.removeEventListener("abort", onAbort)
    })
  })
}

type DirectUploadSettings = Partial<WechatMiniProgramRuntimeSettings> & {
  localEpisodeVideoRoot: string
  runDataDir: string
}

export type WechatMiniProgramDirectUploadWorkspace = {
  queue: {
    running: boolean
    activeTaskId?: string
    activeTaskIds: string[]
    error?: string
  }
  browser: {
    launched: boolean
    loginState: "not-launched" | "login-required" | "logged-in" | "unknown"
    activeUrl?: string
    accounts: WechatMiniProgramPortalAccount[]
    currentAccountId?: string
  }
  tasks: WechatMiniProgramDirectUploadTask[]
  databasePath: string
}

export class WechatMiniProgramDirectUploadCoordinator {
  private readonly repository = new WechatMiniProgramDirectUploadTaskRepository()
  private runtime: WechatMiniProgramDirectUploadRuntime | null = null
  private queueRunning = false
  private queueError: string | undefined
  private readonly processingProgress = new Map<string, string>()
  private readonly activeTasks = new Map<string, AbortController>()
  private runtimePromise: Promise<WechatMiniProgramDirectUploadRuntime> | null = null
  private workerPromise: Promise<void> | null = null
  private window: BrowserWindow | null = null

  constructor(
    private readonly options: {
      getSettings: () => DirectUploadSettings
      regularServiceRunning: () => boolean
      playwrightBrowsersPath: () => string
    },
  ) {
    this.repository.recoverInterrupted()
  }

  registerHandlers(): void {
    ipcMain.handle("wechat-miniprogram-drama:baidu-upload:window:open", async () => {
      this.openWindow()
      this.autoStartQueue()
      return this.refreshWorkspace()
    })
    ipcMain.handle(
      "wechat-miniprogram-drama:baidu-upload:workspace:get",
      () => this.refreshWorkspace(),
    )
    ipcMain.handle(
      "wechat-miniprogram-drama:baidu-upload:task:create",
      (_event, input: DirectUploadCreateInput) => this.createTask(input),
    )
    ipcMain.handle(
      "wechat-miniprogram-drama:baidu-upload:task:retry",
      (_event, id: string) => {
        if (this.activeTasks.has(id)) throw new Error("请等待当前任务结束后再重试")
        this.repository.retry(id)
        this.autoStartQueue()
        return this.workspace()
      },
    )
    ipcMain.handle(
      "wechat-miniprogram-drama:baidu-upload:task:delete",
      (_event, id: string) => {
        if (this.activeTasks.has(id)) throw new Error("正在执行的任务不能删除")
        this.repository.delete(id)
        this.broadcast()
        return this.workspace()
      },
    )
    ipcMain.handle("wechat-miniprogram-drama:baidu-upload:accounts:refresh", async () => {
      if (this.activeTasks.size) throw new Error("请等待执行中的任务结束后再刷新小程序")
      await (await this.ensureRuntime()).refreshAccounts()
      this.broadcast()
      return this.workspace()
    })
    ipcMain.handle("wechat-miniprogram-drama:baidu-upload:task:set-account", (_event, id: string, miniProgramId: string) => {
      const task = this.repository.findById(id)
      if (!task || this.activeTasks.has(id) || task.state === "completed") throw new Error("当前任务不能修改小程序")
      const account = this.requireAccount(miniProgramId)
      this.repository.update(id, { miniProgramId: account.id, miniProgramName: account.name })
      this.broadcast()
      return this.workspace()
    })
    ipcMain.handle("wechat-miniprogram-drama:baidu-upload:queue:start", () => {
      try {
        this.startQueue()
      } catch (error) {
        this.queueError = error instanceof Error ? error.message : String(error)
        this.broadcast()
        throw error
      }
      return this.workspace()
    })
    ipcMain.handle("wechat-miniprogram-drama:baidu-upload:queue:pause", () => {
      this.queueRunning = false
      this.broadcast()
      return this.workspace()
    })
    ipcMain.handle("wechat-miniprogram-drama:baidu-upload:task:cancel-active", async () => {
      if (!this.activeTasks.size) throw new Error("当前没有正在执行的任务")
      this.interruptActiveTask("用户已终止当前任务")
      await this.runtime?.closeBrowser().catch(() => undefined)
      this.broadcast()
      return this.workspace()
    })
    ipcMain.handle("wechat-miniprogram-drama:baidu-upload:browser:focus", async () => {
      await this.focusBrowser()
      return this.workspace()
    })
    ipcMain.handle("wechat-miniprogram-drama:baidu-upload:browser:close", async () => {
      if (this.activeTasks.size) throw new Error("任务上传期间不能关闭浏览器")
      await this.runtime?.closeBrowser()
      this.broadcast()
      return this.workspace()
    })
  }

  workspace(): WechatMiniProgramDirectUploadWorkspace {
    return {
      queue: {
        running: this.queueRunning,
        activeTaskId: this.activeTasks.keys().next().value,
        activeTaskIds: [...this.activeTasks.keys()],
        error: this.queueError,
      },
      browser: this.runtime?.getStatus() ?? {
        launched: false,
        loginState: "not-launched",
        accounts: [],
      },
      tasks: this.repository.list().map(task => task.state === "processing"
        ? { ...task, processingProgress: this.processingProgress.get(task.id) }
        : task),
      databasePath: this.repository.databasePath,
    }
  }

  isBrowserLaunched(): boolean {
    return this.runtime?.getStatus().launched ?? false
  }

  isActive(): boolean {
    return this.queueRunning || this.activeTasks.size > 0 || this.isBrowserLaunched()
  }

  getBrowserInstanceCount(): number {
    return this.isBrowserLaunched() ? 1 : 0
  }

  async focusBrowser(): Promise<void> {
    this.assertDirectModeAvailable()
    await this.ensureRuntime().then((runtime) => runtime.focusBrowser())
    this.autoStartQueue()
    this.broadcast()
  }

  async stop(): Promise<void> {
    this.queueRunning = false
    this.interruptActiveTask("应用正在退出，当前任务已中断")
    const runtime = this.runtime ?? await this.runtimePromise?.catch(() => null)
    await runtime?.stop().catch(() => undefined)
    await this.workerPromise?.catch(() => undefined)
    this.runtime = null
    this.window?.destroy()
    this.window = null
  }

  private requireAccount(id?: string) {
    const account = this.runtime?.getStatus().accounts.find(account => account.id === id)
    if (!account) throw new Error("请先登录微信并刷新小程序列表，再选择目标小程序")
    return account
  }

  private createTask(input: DirectUploadCreateInput) {
    const tasks = prepareDirectUploadTasks(input, this.runtime?.getStatus().accounts ?? [])
    this.repository.createMany(tasks)
    this.autoStartQueue()
    return this.workspace()
  }

  private startQueue(): void {
    this.assertDirectModeAvailable()
    const settings = this.options.getSettings()
    if (!settings.localEpisodeVideoRoot.trim()) {
      throw new Error("请先在微信小程序配置中设置剧集视频根目录")
    }
    if (this.queueRunning) return
    this.queueError = undefined
    this.queueRunning = true
    this.broadcast()
    this.startWorkerIfNeeded()
  }

  private startWorkerIfNeeded(): void {
    if (this.workerPromise) return
    this.workerPromise = this.runQueue().catch(error => {
      this.queueRunning = false
      this.queueError = error instanceof Error ? error.message : String(error)
      this.broadcast()
    }).finally(() => {
      this.workerPromise = null
      if (this.queueRunning && this.repository.findNextQueued()) {
        this.startWorkerIfNeeded()
      }
    })
  }

  private autoStartQueue(): void {
    if (!this.repository.findNextQueued()) return
    try {
      this.startQueue()
    } catch (error) {
      this.queueError = error instanceof Error ? error.message : String(error)
      this.broadcast()
    }
  }

  private async refreshWorkspace(): Promise<WechatMiniProgramDirectUploadWorkspace> {
    await this.runtime?.refreshStatus().catch(() => undefined)
    return this.workspace()
  }

  private async runQueue(): Promise<void> {
    const { selectDirectUploadBatch } = await import("@dramabridge/wechat-miniprogram-drama-automation")
    while (this.queueRunning) {
      const batch = selectDirectUploadBatch(this.repository.list())
      if (!batch.length) {
        this.queueRunning = false
        break
      }
      if (!batch[0]!.miniProgramId) throw new Error("队首任务尚未选择小程序，请在任务列表中指定后开始队列")
      for (const task of batch) this.activeTasks.set(task.id, new AbortController())
      this.broadcast()
      try {
        const runtime = await this.ensureRuntime()
        await runtime.selectAccount(batch[0]!.miniProgramId)
        // A shared login session may switch only after both task promises have
        // settled; separate task pages and cancellation controllers stay owned.
        if (!this.queueRunning || [...this.activeTasks.values()].some(controller => controller.signal.aborted)) continue
        const results = await Promise.allSettled(batch.map(task => {
          const controller = this.activeTasks.get(task.id)!
          return this.processTask(task, controller.signal).finally(() => {
            if (this.activeTasks.get(task.id) === controller) this.activeTasks.delete(task.id)
            this.broadcast()
          })
        }))
        const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected")
        if (failed) throw failed.reason
      } finally {
        for (const task of batch) this.activeTasks.delete(task.id)
        this.broadcast()
      }
    }
    this.broadcast()
  }

  private async processTask(
    task: WechatMiniProgramDirectUploadTask,
    signal: AbortSignal,
  ): Promise<void> {
    const logger = this.logger(task)
    const startedAt = new Date().toISOString()
    let localMaterial: unknown
    try {
      const settings = this.options.getSettings()
      this.repository.update(task.id, {
        state: "inspecting",
        error: undefined,
        startedAt,
        finishedAt: undefined,
      })
      this.broadcast()

      this.repository.update(task.id, { state: "downloading" })
      this.broadcast()
      logger.info("Start checking Baidu Netdisk episodes")
      signal.throwIfAborted()
      const rememberedEpisodeCount = Number(task.inferredEpisodeCount)
      const hasRememberedEpisodeCount = Number.isInteger(rememberedEpisodeCount)
        && rememberedEpisodeCount > 0
      const download = await abortable(ensureBaiduNetdiskShareDownloaded({
        requesterPlatform: "wechat-miniprogram-drama-direct-upload",
        shareText: task.shareText,
        resourceName: task.dramaName,
        localEpisodeVideoRoot: settings.localEpisodeVideoRoot,
        episodeCount: hasRememberedEpisodeCount ? rememberedEpisodeCount : undefined,
        inferEpisodeCount: !hasRememberedEpisodeCount,
        downloadEpisodeVideos: true,
        downloadAssetMaterials: false,
        requiredOwnership: { minimumImages: 0 },
        requiredOwnershipFiles: 0,
        requiredPosterImages: 0,
        requiredAiProductionProofFiles: 0,
        signal,
      }).then(resource => {
        localMaterial = resource
        if (signal.aborted) releaseLocalMaterial(resource)
        return resource
      }), signal)
      signal.throwIfAborted()
      const sourceCount = Number(download.episodeCount)
      if (!Number.isInteger(sourceCount) || sourceCount <= 0) {
        throw new Error("百度网盘资源下载完成，但未能确定有效总集数")
      }

      const {
        findLocalEpisodeVideos,
        prepareEpisodeVideos,
        validateLocalEpisodeMinimumDuration,
        VideoTranscodeQueue,
      } = await import("@dramabridge/media-assets")
      const downloadedEpisodeVideos = await findLocalEpisodeVideos({
        localEpisodeVideoRoot: settings.localEpisodeVideoRoot,
        resourceName: task.dramaName,
      })
      const sourceIndexes = downloadedEpisodeVideos.map((episode) => episode.index)
      const expectedIndexes = Array.from({ length: sourceCount }, (_, index) => index + 1)
      if (
        sourceIndexes.length !== expectedIndexes.length
        || sourceIndexes.some((value, index) => value !== expectedIndexes[index])
      ) {
        throw new Error(
          `本地下载后的剧集校验失败：期望1-${sourceCount}，实际${sourceIndexes.join("、") || "无"}`,
        )
      }
      this.repository.update(task.id, {
        state: "processing",
        inferredEpisodeCount: sourceCount,
        episodeIndexes: sourceIndexes,
        localPath: download.localPath,
      })
      this.broadcast()
      const cacheDir = runPaths(resolveFromAppRoot(settings.runDataDir)).cacheDir
      let location = { localEpisodeVideoRoot: settings.localEpisodeVideoRoot, resourceName: task.dramaName }
      let episodes = downloadedEpisodeVideos
      if (task.videoProcessing) {
        signal.throwIfAborted()
        const result = await separateVideos(path.dirname(episodes[0]!.file), task.splitSeconds ?? 0,
          message => {
            signal.throwIfAborted()
            this.processingProgress.set(task.id, message)
            this.broadcast()
            logger.info(message)
          },
          (message, details) => logger.info(message, details),
          {
            mergeAndSplit: task.videoProcessing === "split",
            upload: { episodes, cacheRoot: path.join(cacheDir, "direct-upload-videos") },
          })
        signal.throwIfAborted()
        location = { localEpisodeVideoRoot: path.dirname(result.output), resourceName: path.basename(result.output) }
        episodes = await findLocalEpisodeVideos(location)
        if (episodes.length !== result.count || episodes.some((episode, index) => episode.index !== index + 1))
          throw new Error("处理后的视频集数或集号不完整")
      }
      this.processingProgress.set(task.id, "正在检查时长和文件大小")
      this.broadcast()
      const episodeCount = episodes.length
      await abortable(validateLocalEpisodeMinimumDuration({
        ...location,
        episodeCount,
        minimumDurationSeconds: Number(settings.episodeVideoMinimumDurationSeconds),
        concurrency: 4,
        signal,
        onLog: (message) => logger.info(message),
      }), signal)
      signal.throwIfAborted()

      const maxFileMegabytes = Math.max(
        1,
        Math.floor(Number(settings.episodeVideoMaxFileMegabytes) || 490),
      )
      const targetFileMegabytes = Math.max(
        1,
        Math.floor(Number(settings.episodeVideoTargetFileMegabytes) || 480),
      )
      if (targetFileMegabytes >= maxFileMegabytes) {
        throw new Error("视频压缩目标体积必须小于单集视频上限")
      }
      const videoTranscodeQueue = new VideoTranscodeQueue({
        concurrency: Math.max(
          1,
          Math.floor(Number(settings.videoTranscodeConcurrency) || 2),
        ),
        onLog: (message) => logger.info(message),
      })
      const episodeVideos = await abortable(prepareEpisodeVideos({
        episodes,
        queue: videoTranscodeQueue,
        cacheRootDir: path.join(cacheDir, "video-transcodes"),
        policy: {
          maxFileBytes: maxFileMegabytes * 1_000_000,
          targetFileBytes: targetFileMegabytes * 1_000_000,
          audioBitrateKbps: 128,
          threadsPerJob: Math.max(
            1,
            Math.floor(Number(settings.videoTranscodeThreadsPerJob) || 2),
          ),
        },
        replaceSource: !task.videoProcessing,
        signal,
        onLog: (message) => logger.info(message),
      }), signal)
      signal.throwIfAborted()

      if (task.videoProcessing) {
        for (const episode of episodeVideos) {
          if (episode.transcoded) await assertUploadBitrate(episode.file, episode.index)
          signal.throwIfAborted()
        }
      }

      this.repository.update(task.id, {
        state: "waiting-login",
        episodeIndexes: episodes.map(episode => episode.index),
        uploadTotalCount: episodeCount,
        uploadCompletedCount: 0,
      })
      this.broadcast()

      const runtime = await this.ensureRuntime()
      await runtime.upload({
        taskId: task.id,
        miniProgramId: task.miniProgramId!,
        resourceName: task.dramaName,
        dramaName: task.dramaName,
        episodeCount,
        episodeVideos,
        signal,
        onAuthenticated: (account) => {
          this.repository.update(task.id, {
            state: "uploading",
            uploadAccountLabel: account.name,
          })
          this.broadcast()
        },
        onProgress: ({ completed, total }) => {
          this.repository.update(task.id, {
            state: "uploading",
            uploadCompletedCount: completed,
            uploadTotalCount: total,
          })
          this.broadcast()
        },
      })

      this.repository.update(task.id, {
        state: "completed",
        uploadCompletedCount: episodeCount,
        uploadTotalCount: episodeCount,
        finishedAt: new Date().toISOString(),
      })
      logger.info("Baidu direct upload task completed", { episodeCount })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const interrupted = signal.aborted
        || (error instanceof Error && error.name === "AbortError")
        || /\[(?:upload-)?interrupted\]/i.test(message)
      const loginRequired = this.runtime?.getStatus().loginState === "login-required"
        || /登录|login/i.test(message)
      const targetState = interrupted || loginRequired ? "interrupted" : "failed"
      const alreadyRecorded = this.repository.findById(task.id)?.state === targetState
      if (!alreadyRecorded) {
        this.repository.update(task.id, {
          state: targetState,
          error: message,
          finishedAt: new Date().toISOString(),
        })
        if (interrupted || loginRequired) {
          logger.warn("Baidu direct upload task interrupted", { errorMessage: message })
        } else {
          logger.error("Baidu direct upload task failed", { errorMessage: message })
        }
      }
      if (interrupted || loginRequired) this.queueRunning = false
    } finally {
      this.processingProgress.delete(task.id)
      releaseLocalMaterial(localMaterial)
    }
  }

  private assertDirectModeAvailable(): void {
    if (this.options.regularServiceRunning()) {
      throw new Error("微信小程序常规服务正在运行，请先关闭常规服务再使用视频集合上传")
    }
  }

  private async ensureRuntime(): Promise<WechatMiniProgramDirectUploadRuntime> {
    this.assertDirectModeAvailable()
    if (this.runtime) return this.runtime
    if (this.runtimePromise) return this.runtimePromise
    this.runtimePromise = this.createRuntime().finally(() => { this.runtimePromise = null })
    return this.runtimePromise
  }

  private async createRuntime(): Promise<WechatMiniProgramDirectUploadRuntime> {
    process.env.PLAYWRIGHT_BROWSERS_PATH = this.options.playwrightBrowsersPath()
    const { startWechatMiniProgramDirectUploadRuntime } = await import(
      "@dramabridge/wechat-miniprogram-drama-automation"
    )
    const settings = this.options.getSettings()
    this.runtime = startWechatMiniProgramDirectUploadRuntime({
      settings,
      userDataDir: accountProfilePaths(runPaths(resolveFromAppRoot(settings.runDataDir)).servicesDir, "baidu-direct-upload").userDataDir,
      onTaskInterrupted: (reason, taskId) => this.interruptActiveTask(reason, taskId),
    })
    return this.runtime
  }

  private openWindow(): void {
    if (this.window && !this.window.isDestroyed()) {
      this.window.show()
      this.window.focus()
      return
    }

    const window = new BrowserWindow({
      width: 1000,
      height: 720,
      minWidth: 860,
      minHeight: 600,
      show: false,
      title: directUploadWindowTitle,
      icon: platformWindowIconPath("wechat-miniprogram.png"),
      autoHideMenuBar: true,
      backgroundColor: "#fafafa",
      webPreferences: {
        preload: path.join(__dirname, "preload.mjs"),
        sandbox: false,
      },
    })
    this.window = window
    configureNativeChildWindow(window, directUploadWindowTitle)
    window.once("ready-to-show", () => window.show())
    window.on("closed", () => {
      if (this.window === window) this.window = null
    })

    const devServerUrl = process.env.VITE_DEV_SERVER_URL
    if (devServerUrl) {
      const url = new URL(devServerUrl)
      url.searchParams.set("window", directUploadWindowMode)
      void window.loadURL(url.toString())
    } else {
      void window.loadFile(
        path.join(process.env.APP_ROOT ?? path.join(__dirname, "..", ".."), "dist", "index.html"),
        { query: { window: directUploadWindowMode } },
      )
    }
  }

  private broadcast(): void {
    const workspace = this.workspace()
    emitIpcEvent("wechat-miniprogram-drama:baidu-upload:workspace:changed", workspace)
  }

  private interruptActiveTask(reason: string, onlyTaskId?: string): void {
    if (!this.activeTasks.size) return
    this.queueRunning = false
    this.queueError = reason
    const error = taskInterruptionError(reason)
    for (const [taskId, controller] of this.activeTasks) {
      if (onlyTaskId && taskId !== onlyTaskId || controller.signal.aborted) continue
      controller.abort(error)
      const task = this.repository.findById(taskId)
      if (task && !["completed", "failed", "interrupted"].includes(task.state)) {
        this.repository.update(taskId, { state: "interrupted", error: reason, finishedAt: new Date().toISOString() })
        this.logger(task).warn("视频集合上传任务已中断", { errorMessage: reason })
      }
    }
    this.broadcast()
  }

  private logger(task: WechatMiniProgramDirectUploadTask) {
    const settings = this.options.getSettings()
    return createElectronPlatformLogger({
      platform: "wechat-miniprogram-drama",
      scope: "baidu-direct-upload",
      context: { taskId: task.id, dramaName: task.dramaName },
      logDir: runPaths(resolveFromAppRoot(settings.runDataDir)).logDir,
      retentionDays: Number.parseInt(settings.logRetentionDays ?? "3", 10) || 3,
    })
  }
}
