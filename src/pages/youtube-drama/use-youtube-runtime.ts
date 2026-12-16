import { useCallback, useEffect, useRef, useState } from "react";
import {youtubeAccountName} from "@/platforms/youtube-drama/names";
import { useNotification } from "@/hooks/use-notification";
import { useWorkspacePageActive } from "@/components/workspace-toolbar";
import {
  youtubeService,
  type YoutubeStatus,
  type YoutubeEnvironment,
  type YoutubeTask,
  type YoutubeAccount,
  type YoutubeOauth,
  type YoutubeSavedLogin,
} from "@/platforms/youtube-drama/service";
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
export function useYoutubeRuntime() {
  const refreshSequence = useRef(0);
  const active = useWorkspacePageActive();
  const [status, setStatus] = useState<YoutubeStatus>({
    running: false,
    starting: false,
    installing: false,
    logDir: "",
  });
  const [environment, setEnvironment] = useState<YoutubeEnvironment | null>(null);
  const [tasks, setTasks] = useState<YoutubeTask[]>([]);
  const [accounts, setAccounts] = useState<YoutubeAccount[]>([]);
  const [browserLogins,setBrowserLogins]=useState<YoutubeSavedLogin[]>([]);
  const [oauth, setOauth] = useState<YoutubeOauth | null>(null);
  const [paused, setPaused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [listErrors, setListErrors] = useState({ tasks: false, accounts: false });
  const [refreshError, setRefreshError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(true);
  useNotification(error || status.error, "error", "操作失败", active);
  useNotification(refreshError, "warning", "页面数据更新失败", active);
  useNotification(notice, "success", undefined, active);
  useNotification(oauth?.status === "error" ? oauth.message || "授权失败" : "", "error", "Google 授权失败", active);
  useNotification(oauth?.status === "success" ? "账号授权已完成" : "", "success", undefined, active);
  const refresh = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    try {
      const next = await youtubeService.status();
      if (sequence !== refreshSequence.current) return;
      setStatus(next);
      const [taskResult, accountResult, envResult, authResult] = await Promise.allSettled([
        youtubeService.request<{ tasks: YoutubeTask[]; settings: { paused: boolean } }>(
          "/api/tasks",
        ),
        youtubeService.request<{ accounts: YoutubeAccount[];browserLogins?:YoutubeSavedLogin[] }>("/api/accounts"),
        next.running ? youtubeService.request<YoutubeEnvironment>("/api/environment") : Promise.resolve(null),
        next.running ? youtubeService.request<YoutubeOauth>("/api/oauth/status") : Promise.resolve(null),
      ]);
      if (sequence !== refreshSequence.current) return;
      setListErrors({ tasks: taskResult.status === "rejected", accounts: accountResult.status === "rejected" });
      if (taskResult.status === "fulfilled") {
        const taskData = taskResult.value;
        setTasks(taskData.tasks.map(task=>({...task,payload:{...task.payload,accountName:task.payload.accountName?youtubeAccountName(task.payload.accountName):undefined}})));
        setPaused(taskData.settings.paused);
      }
      if (accountResult.status === "fulfilled") {
        const accountData = accountResult.value;
        setAccounts(accountData.accounts.map(account=>({...account,name:youtubeAccountName(account.name),
          browser:account.browser?{...account.browser,channelName:account.browser.channelName?youtubeAccountName(account.browser.channelName):undefined}:undefined})));
        setBrowserLogins(accountData.browserLogins??[]);
      }
      if (envResult.status === "fulfilled") setEnvironment(envResult.value);
      if (authResult.status === "fulfilled") setOauth(authResult.value);
      const failures = [taskResult, accountResult, envResult, authResult]
        .flatMap((result,index) => result.status === "rejected" ? [`${["任务列表","账号列表","运行环境","授权状态"][index]}：${errorText(result.reason)}`] : []);
      setRefreshError(failures.length ? `部分页面数据未能更新，已保留上次记录。\n${failures.join("\n")}` : "");
    } catch (error) {
      if (sequence === refreshSequence.current) setListErrors({ tasks: true, accounts: true });
      throw error;
    } finally {
      if (sequence === refreshSequence.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    let disposed = false;
    let polling = false;
    const poll = async () => {
      if (polling || disposed) return;
      polling = true;
      try {
        await refresh();
      } catch (e) {
        if (!disposed) setRefreshError(`无法更新页面状态，已保留上次记录。\n${errorText(e)}`);
      } finally {
        polling = false;
      }
    };
    void poll();
    window.addEventListener("youtube:tasks-changed", poll);
    const timer = setInterval(() => {
      void poll();
    }, 2500);
    return () => {
      disposed = true;
      window.removeEventListener("youtube:tasks-changed", poll);
      clearInterval(timer);
    };
  }, [refresh, active]);

  const run = async (operation: () => Promise<unknown>, options?: { refresh?: boolean }) => {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await operation();
    } catch (e) {
      setError(errorText(e));
      return;
    } finally {
      setBusy(false);
    }
    if (options?.refresh !== false) {
      try { await refresh(); }
      catch (e) { setRefreshError(`操作已完成，但页面数据未能更新。\n${errorText(e)}`); }
    }
  };
  const locked = busy || status.starting || status.installing;
  return {
    status,
    loading,
    environment,
    tasks,
    accounts,
    browserLogins,
    oauth,
    paused,
    busy,
    locked,
    error,
    refreshError,
    listErrors,
    notice,
    run,
    refresh,
    setNotice,
  };
}
export type YoutubeModel = ReturnType<typeof useYoutubeRuntime>;
