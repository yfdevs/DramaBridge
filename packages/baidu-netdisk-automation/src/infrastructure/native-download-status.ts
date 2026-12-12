export type NativeTask = {
  id?: unknown; name?: unknown; server_path?: unknown; local_path?: unknown;
  status?: unknown; size?: unknown; finish_size?: unknown; rate?: unknown;
};

/** Client versions return an array, JSON text, or an empty string with count=0. */
export function decodeNativeDownloadTasks(payload: { errorNo?: unknown; items?: unknown; count?: unknown; active?: boolean } | undefined): NativeTask[] {
  if (!payload || Number(payload.errorNo) !== 0) throw new Error("客户端下载任务列表暂不可用");
  let items = payload.items;
  if (typeof items === "string") {
    try { items = !items.trim() && Number(payload.count) === 0 ? [] : JSON.parse(items); }
    catch { throw new Error("客户端下载任务列表格式不可用"); }
  }
  let tasks = Array.isArray(items) ? items : (items as { tasks?: unknown } | undefined)?.tasks;
  if (typeof tasks === "string") {
    try { tasks = !tasks.trim() && Number(payload.count) === 0 ? [] : JSON.parse(tasks); }
    catch { throw new Error("客户端下载任务列表格式不可用"); }
  }
  if (!Array.isArray(tasks) || tasks.some(task => !task || typeof task !== "object")) throw new Error("客户端下载任务列表格式不可用");
  if (!tasks.length && payload.active) throw new Error("网盘仍有下载或排队任务，但返回了空列表，暂时无法确认进度");
  return tasks;
}

/** Serialized into the client page; keep dependencies inside this function. */
export function selectNativeDownloadStatus(list: NativeTask[], options: {
  targetName: string; expectedServerPath?: string; expectedDownloadRoot?: string; targetNames?: string[];
}) {
  const helpers = {
    normalized(value: unknown) { return String(value || "").trim(); },
    nameFromPath(value: unknown) { return String(value || "").split(/[\\/]/).filter(Boolean).pop() || ""; },
    normalizeServerPath(value: unknown) { return "/" + String(value || "").split("/").filter(Boolean).join("/"); },
    normalizeLocalPath(value: unknown) {
      const raw = String(value || "");
      const normalized = raw.replace(/\\/g, "/").replace(/\/+$/g, "");
      // POSIX paths can be case-sensitive. Only Windows drive and UNC paths
      // use case-insensitive matching, independent of the automation host OS.
      return /^(?:[a-z]:[\\/]|\\\\)/i.test(raw) ? normalized.toLowerCase() : normalized;
    },
    complete(task: NativeTask) {
      const size = Number(task.size), finished = Number(task.finish_size);
      const status = String(task.status || "").trim();
      if (status === "5") return false;
      if (/未.*完成|未下载|失败|错误|取消|校验中|下载中|等待|排队|暂停|incomplete|unfinished|unsuccess|not[ _-]?(?:complete|finished|done)|fail|error|cancel|downloading|pending|queued|paused|verifying/i.test(status)) return false;
      // A friendly status label cannot override known incomplete byte counts.
      if (Number.isFinite(size) && size > 0 && task.finish_size != null && task.finish_size !== "") return Number.isFinite(finished) && finished === size;
      return /^(?:已完成|下载完成|已下载|完成|success|successful|finished|complete|completed|done)$/i.test(status);
    },
  };
  const grouped = Boolean(options.targetNames?.length);
  if (grouped && !options.expectedDownloadRoot) throw new Error("逐集下载状态检查缺少下载目录");
  const names = new Set((options.targetNames?.length ? options.targetNames : [options.targetName]).map(helpers.normalized));
  const matches = list.filter(task => {
    if (![task.name, helpers.nameFromPath(task.server_path), helpers.nameFromPath(task.local_path)].some(name => names.has(helpers.normalized(name)))) return false;
    if (options.expectedServerPath && helpers.normalizeServerPath(task.server_path) !== helpers.normalizeServerPath(options.expectedServerPath)) return false;
    if (options.expectedDownloadRoot) {
      const local = helpers.normalizeLocalPath(task.local_path), root = helpers.normalizeLocalPath(options.expectedDownloadRoot);
      if (local !== root && !local.startsWith(root + "/")) return false;
    }
    return true;
  });
  const matched = matches[0];
  const matchedNames = new Set(matches.flatMap(task =>
    [task.name, helpers.nameFromPath(task.server_path), helpers.nameFromPath(task.local_path)].map(helpers.normalized),
  ));
  const allExpectedPresent = [...names].every(name => matchedNames.has(name));
  const failed = matches.find(task => String(task.status) === "5" || /失败|错误|failed|error/i.test(String(task.status || "")));
  return {
    matched: matched ? {
      id: String(matched.id || ""),
      name: grouped ? options.targetName : String(matched.name || ""),
      serverPath: String(matched.server_path || ""),
      localPath: grouped ? options.expectedDownloadRoot : String(matched.local_path || ""),
      status: grouped && failed ? String(failed.status) : grouped ? `${matches.filter(helpers.complete).length}/${matches.length}个单集任务完成` : String(matched.status || ""),
      size: grouped ? String(matches.reduce((sum, task) => sum + (Number(task.size) || 0), 0)) : String(matched.size || ""),
      finishSize: grouped ? String(matches.reduce((sum, task) => sum + (Number(task.finish_size) || 0), 0)) : String(matched.finish_size || ""),
      rate: String(matches.find(task => !helpers.complete(task))?.rate || matched.rate || ""),
      completed: grouped ? allExpectedPresent && matches.every(helpers.complete) : helpers.complete(matched),
    } : undefined,
    tasks: list.map(task => [task.name, task.status, `${task.finish_size}/${task.size}`, task.rate, task.server_path, task.local_path].map(helpers.normalized).filter(Boolean).join(" ")),
  };
}
