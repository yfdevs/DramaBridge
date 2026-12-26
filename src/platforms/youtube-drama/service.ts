import type { Json } from "@dramabridge/youtube-automation";

export type YoutubeConfig = {
  concurrency: import("./concurrency").YoutubeConcurrency;
  pythonExecutable: string;
  browserExecutablePath:string;
  proxy: string;
  paused: boolean;
  webPort: number;
};
export type YoutubeStatus = {
  accelerationWarning?: string;
  running: boolean;
  starting: boolean;
  installing: boolean;
  startedAt?: number;
  installStage?: string;
  pid?: number;
  error?: string;
  logDir: string;
  webUrls?: string[];
};
export type YoutubeEnvironment = {
  python: string;
  executable?: string;
  compatible: boolean;
  ready: boolean;
  modules: Record<string, boolean>;
  ffmpeg: boolean;
  ffprobe: boolean;
  acceleration?: { torch_available?: boolean; device: string; name?: string; torch_version?: string; errors: string[] };
};
export type YoutubeAccount = {
  id: string;
  name: string;
  authorized: boolean;
  uploadMethod?: "api" | "browser";
  browser?: {
    channelKey?:string;
    googleAccount?:string;
    saved: boolean;
    busy: boolean;
    channelId?: string;
    channelName?: string;
    savedAt?: string;
    checkedAt?: string;
    needsLogin?: boolean;
    source?: "browser" | "cookies";
    profileId?: string;
  };
};
export type YoutubeSavedLogin = {profileId:string;googleAccount?:string;channelName?:string;savedAt:string;needsLogin?:boolean};
export type YoutubeTaskFailure = {
  code: string;
  title: string;
  reason: string;
  action: string;
  detail?: string;
  stage?: string;
  exitCode?: number;
};
export type YoutubeEpisode = {
  index: number;
  title?: string;
  source?: string;
  status: string;
  stage?: string;
  percent?: number | null;
  videoUrl?: string;
};
export type YoutubeTask = {
  id: string;
  status: string;
  auto_retry_count?: number;
  retry_at?: string | null;
  payload: {
    resourceName: string;
    episodeCount?: number | null;
    timeoutSeconds?: number;
    fast?: boolean;
    description?: string;
    tags?: string[];
    title?: string;
    privacy?: string;
    mode?: string;
    compress?: boolean;
    accountId?: string;
    accountName?: string;
    uploadMethod?: "api" | "browser";
    channelId?: string;
    noUpload?: boolean;
    rightsManagement?: boolean;
    contentIdMatching?: boolean;
  };
  progress?: {
    failure?: YoutubeTaskFailure;
    retryStage?: string;
    resumeStage?: string;
    mergeAttempt?: number;
    repairStep?: "encode" | "verify";
    retryLimit?: number;
    percent?: number | null;
    downloadAttempt?: number;
    transferredBytes?: number;
    totalBytes?: number;
    speedText?: string;
    etaText?: string;
    etaScope?: "item";
    stage?: string;
    message?: string;
    elapsedSeconds?: number;
    processedSeconds?: number;
    durationSeconds?: number;
    episodeIndex?: number;
    episodeCount?: number;
    completedItems?: number;
    totalItems?: number;
    lastAdvanceSeconds?: number;
    frame?: number;
    fps?: number;
  } | null;
  timings?: {
    active?: { stage: string; startedAt: string } | null;
    stages?: Record<string, { elapsedSeconds: number; runs: number; lastOutcome?: string }>;
  };
  error?: string | null;
  logs?: string;
  result?: {
    videoUrls?: string[];
    episodes?: YoutubeEpisode[];
    episodeCount?: number;
    completedEpisodes?: number;
  } | null;
  created: string;
  updated: string;
};
export type YoutubeConfigResult = {
  config: YoutubeConfig;
  path: string;
  dataDirectory: string;
  credentialsImported: boolean;
};
export type YoutubeOauth = { status: string; message?: string };

export const isYoutubeWeb = document.documentElement.dataset.youtubeWeb === "true";
async function webRequest<T>(route: string, body?: unknown): Promise<T> {
  const response = await fetch(route, {
    credentials: "same-origin",
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const value = await response.json().catch(() => {
    throw new Error("服务响应异常，请刷新页面后重试");
  });
  if (!response.ok) throw new Error(value.error || "Web 请求失败");
  return value as T;
}
function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  if (isYoutubeWeb) {
    if (channel === "youtube-drama:service:status") return webRequest<T>("/web-api/status");
    if (channel === "youtube-drama:api:request") {
      const route = args[0] as string;
      const popup = route === "/api/oauth/start" ? window.open("about:blank", "_blank") : null;
      if (popup) popup.opener = null;
      return webRequest<T>("/web-api/request", { route, body: args[1] })
        .then((result) => {
          if (route === "/api/oauth/start") {
            const url = new URL(String((result as { url?: string }).url ?? ""));
            if (url.protocol !== "https:" || url.hostname !== "accounts.google.com")
              throw new Error("Google 授权地址无效");
            if (popup) popup.location.href = url.href;
          }
          return result;
        })
        .catch((error) => {
          popup?.close();
          throw error;
        });
    }
    return Promise.reject(new Error("请在桌面端配置此项"));
  }
  if (!window.ipcRenderer)
    return Promise.reject(new Error("请在 DramaBridge 桌面应用中使用 YouTube"));
  return window.ipcRenderer.invoke(channel, ...args) as Promise<T>;
}

export const youtubeService = {
  openTestUsers: () => invoke<void>("youtube-drama:oauth:open-test-users"),
  openWeb: (url?: string) => invoke<void>("youtube-drama:web:open", url),
  status: () => invoke<YoutubeStatus>("youtube-drama:service:status"),
  start: () => invoke<YoutubeStatus>("youtube-drama:service:start"),
  stop: () => invoke<YoutubeStatus>("youtube-drama:service:stop"),
  config: () => invoke<YoutubeConfigResult>("youtube-drama:config:get"),
  saveConfig: (config: Partial<YoutubeConfig>) =>
    invoke<YoutubeConfigResult>("youtube-drama:config:save", config),
  selectPython: () => invoke<string | null>("youtube-drama:config:select-python"),
  selectBrowser:()=>invoke<string|null>("youtube-drama:config:select-browser"),
  detectBrowser:()=>invoke<{path:string;name:string}>("youtube-drama:browser:detect"),
  testBrowser:(file:string)=>invoke<{ok:boolean;message:string;path?:string}>("youtube-drama:browser:test",file),
  importCredentials: () => invoke<{ imported: boolean } | null>("youtube-drama:credentials:import"),
  checkEnvironment: () => invoke<YoutubeEnvironment>("youtube-drama:environment:check"),
  install: () => invoke<{ started: boolean }>("youtube-drama:environment:install"),
  request: <T = Json>(route: string, body?: Json) =>
    invoke<T>("youtube-drama:api:request", route, body),
};
