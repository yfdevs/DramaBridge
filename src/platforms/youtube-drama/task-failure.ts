import type { YoutubeTask, YoutubeTaskFailure } from "./service";

export function youtubeTaskFailure(task: YoutubeTask): YoutubeTaskFailure | null {
  if (task.status && task.status !== "failed") return null;
  const saved = task.progress?.failure;
  if (!task.error && !saved && task.status !== "failed") return null;
  const evidence = saved?.detail || youtubeFailureEvidence(task.logs) || task.error || "";
  const stage = saved?.stage ?? task.progress?.stage;
  const corrected = (code: string, title: string, reason: string, action: string): YoutubeTaskFailure =>
    ({...saved, code, title, reason, action, stage, detail: youtubeSafeDiagnostic(evidence)});
  if (saved?.code === "NVIDIA_ACCELERATION_UNAVAILABLE") return saved;
  if (evidence.includes("网盘解压失败：") && (!saved || saved.code === "PROCESS_FAILED")) {
    return corrected("NETDISK_ARCHIVE_FAILED", "百度网盘云解压失败",
      "百度网盘未完成压缩包解压，尚未进入本地视频处理。",
      "用同一网盘账号手动解压该文件，查看网盘提示。若仍失败，请改用已解压的素材目录。");
  }
  if (saved?.code === "NETDISK_ARCHIVE_FAILED" || saved?.code === "NETDISK_ARCHIVE_PASSWORD") return saved;
  if (saved?.code === "DEMUCS_FAST_FAIL") return saved;
  if (/demucs 分离失败.*returned non-zero exit status 3221226505\b/i.test(evidence)) {
    return {...corrected("DEMUCS_FAST_FAIL", "人声分离进程异常退出",
      "Windows 快速失败（0xC0000409），旧记录无法判断具体故障模块。",
      "按失败时间查看 Windows 应用程序错误。更新后重试原任务，可记录分离进程诊断信息。"), exitCode: 3221226505};
  }
  if (/FileNotFoundError|no such file or directory|系统找不到指定的文件/i.test(evidence)) {
    return corrected("FILE_NOT_FOUND", "所需文件或程序未找到", "当前步骤引用的文件或程序不存在，具体路径见原始错误。", "核对素材路径和运行环境，恢复缺失文件或程序后重试。");
  }
  if (/PermissionError|permission denied|拒绝访问/i.test(evidence)) {
    return corrected("FILE_ACCESS_DENIED", "文件或目录无法访问", "系统拒绝了当前文件操作，具体路径见原始错误。", "检查目录权限和文件占用情况后重试。");
  }
  if (/\[MEDIA_INPUT_CHANGED\]/i.test(evidence)) {
    return corrected("MEDIA_INPUT_CHANGED", "视频文件尚未稳定", "检查期间视频仍在写入、被替换或已删除，无法确认成片完整性。",
      "等待下载或文件复制完成，避免其他程序修改任务视频，然后重试。");
  }
  if (/\[MEDIA_PROCESS_TIMEOUT\]/i.test(evidence) || /Command\s+.*?['"/\\]ffmpeg(?:\.exe)?['"].*?timed out/i.test(evidence)) {
    return corrected("MEDIA_PROCESS_TIMEOUT", "本地视频处理超时", "FFmpeg 未在等待上限内完成当前处理步骤，具体原因尚未确认。",
      "检查素材盘是否繁忙及系统资源占用，确认原始错误中的处理步骤后重试。");
  }
  if (/\[MEDIA_PROBE_TIMEOUT\]/i.test(evidence) || /Command\s+.*?['"/\\]ffprobe(?:\.exe)?['"].*?timed out/i.test(evidence)) {
    return corrected("MEDIA_PROBE_TIMEOUT", "本地视频检查超时", "本地视频检查超过等待上限；文件大小、磁盘速度等具体原因尚未确认。",
      "确认视频已下载完整，检查素材盘是否繁忙，减少同时处理的任务后重试。");
  }
  if ((stage === "downloading" || stage === "waiting_download") && evidence.includes("[download-task-status-unavailable]")) {
    return corrected("NETDISK_STATUS_UNAVAILABLE", "暂时读不到网盘下载进度",
      "网盘客户端可以独立下载文件。应用已保留原下载，文件可能仍在传输。",
      "先在百度网盘的传输列表核对进度。连接恢复后，重试原任务即可。");
  }
  if ((stage === "downloading" || stage === "waiting_download") && /桌面桥接请求超时|\[NETDISK_BRIDGE_TIMEOUT\]/.test(evidence)) {
    return corrected("NETDISK_BRIDGE_TIMEOUT", "本机网盘响应超时", "网盘可能仍在下载。重试时会先核对已有的下载进度。",
      "确认百度网盘客户端已连接后，重试原任务即可，无需新建任务。");
  }
  // The queue has already classified the last failure of an automatic retry.
  if (task.auto_retry_count && saved?.code === "NETWORK_ERROR" && saved.detail) return saved;
  if ((!saved || ["NETWORK_ERROR", "PROCESS_FAILED"].includes(saved.code)) &&
      /(?:timed out|timeout|超时)/i.test(evidence) && !/locator\.|page\.|proxyerror|connectionerror|sslerror|connecttimeout|readtimeout/i.test(evidence)) {
    return corrected("OPERATION_TIMEOUT", "操作等待超时", "当前步骤未在等待上限内完成；仅凭超时无法确认具体原因。",
      "查看失败步骤和原始错误，确认对应程序或服务是否正常，再重试。");
  }
  if (/locator\.(?:click|fill|waitFor):|page\.waitForFunction:/i.test(evidence)) {
    return corrected("BROWSER_FORM_ERROR", "YouTube 页面操作未完成", "页面控件操作未完成；是否被弹窗遮挡或页面变化需核对保留页面。",
      "查看保留的 Studio 页面并处理提示；若已生成视频草稿，请先核对草稿，避免重复上传。");
  }
  if (saved?.code === "NETWORK_ERROR" && saved.detail && !/googleapis\.com|accounts\.google\.com|youtube\.com/i.test(evidence)) {
    return /connectionerror|connection reset|proxyerror|sslerror|connecttimeout|readtimeout|网络连接错误/i.test(evidence)
      ? corrected("NETWORK_ERROR", "网络请求未完成", "请求发生连接或传输错误，具体服务及原因以原始错误为准。", "查看原始错误中的服务地址，检查对应服务的网络和代理设置后重试。")
      : corrected("PROCESS_FAILED", "失败原因尚未确认", "原始错误不足以证明 Google 连接失败。", "根据原始错误核对失败步骤，再处理或重试。");
  }
  if (saved?.code === "NETWORK_ERROR" && !saved.detail && !youtubeFailureEvidence(task.logs) && /Google/i.test(saved.title)) {
    return {...saved, code:"PROCESS_FAILED", title:"失败原因尚未确认", stage,
      reason:"历史记录只保存了错误结论，没有原始错误，无法核实具体原因。",
      action:"请保留任务记录；再次执行后查看原始错误，或复制诊断信息用于排查。"};
  }
  const storageSource = [task.error, saved?.detail].filter(Boolean).join("\n");
  if (/BAIDU_NETDISK_CLOUD_FULL|百度网盘(?:云端)?空间不足|百度网盘已满/.test(storageSource)) {
    return {
      ...saved,
      code: "NETDISK_CLOUD_FULL",
      title: "百度网盘云端空间不足",
      reason: "百度网盘没有足够的云端空间保存或转存素材",
      action: "清理百度网盘空间或扩容后重试",
      stage: saved?.stage ?? task.progress?.stage,
    };
  }
  if (/BAIDU_NETDISK_DISK_FULL|本地素材盘空间不足/.test(storageSource)) {
    return {
      ...saved,
      code: "MATERIAL_DISK_FULL",
      title: "本地素材盘空间不足",
      reason: "素材目录所在的本地磁盘没有足够空间继续下载",
      action: "释放本地素材盘空间或在全局配置中更换素材目录后重试",
      stage: saved?.stage ?? task.progress?.stage,
    };
  }
  if (saved && !["PROCESS_FAILED", "QUOTA_EXCEEDED"].includes(saved.code)) return saved;
  // Older workers retained the useful message only in logs. Use the final
  // exception in the latest attempt, avoiding recovered errors earlier in logs.
  const generic = /程序退出.*代码|处理程序异常退出/.test(task.error ?? "");
  const attempt = (task.logs ?? "").split("开始 / 恢复任务").pop() ?? "";
  const source = generic ? youtubeFailureEvidence(attempt) : task.error ?? evidence;
  const quotaSource = saved?.detail || youtubeFailureEvidence(attempt) || source;
  if (/网页上传结果待核对/.test(quotaSource)) {
    return {
      ...saved,
      code: "BROWSER_UPLOAD_UNCONFIRMED",
      title: "网页上传结果待核对",
      reason: "已取得视频编号，尚未确认保存结果",
      action: "在所选频道核对视频后重试原任务，程序会用已记录的视频编号核对上传结果",
      stage: "uploading",
    };
  }
  if (/video uploads per day/i.test(quotaSource)) {
    return {
      ...saved,
      code: "UPLOAD_DAILY_QUOTA_EXCEEDED",
      title: "YouTube 今日上传额度已用完",
      reason: "当前 Google API 项目的每日视频上传额度已耗尽。使用同一项目的多个频道共用这份额度",
      action:
        "请暂停重试，等每日额度恢复后继续。额度按美国太平洋时间午夜重置（北京时间夏令时15:00、冬令时16:00）。可在 Google Cloud 控制台查看 Video Uploads per day 配额；长期不足时申请提高配额。重新登录或换用同一项目下的频道无法恢复额度",
      stage: "uploading",
    };
  }
  if (saved) return saved;
  if (/上传会话无法恢复|上传会话已失效|无法安全恢复上传/.test(source)) {
    return {
      code: "UPLOAD_SESSION_INVALID",
      title: "上传会话无法恢复",
      reason: "原上传会话已失效、未完整保存，或待上传文件已变化，无法安全续传",
      action: "先到该账号的 YouTube Studio 核对视频是否已上传，再处理原上传会话，避免重复上传",
      stage: "uploading",
    };
  }
  if (/invalid_grant|token 已失效|授权缺失或已失效|授权已失效/.test(source) &&
      (/invalid_grant/.test(source) || !/(?:不能证明|无法确认|不能确认|不代表).{0,12}授权已失效/.test(source))) {
    return {
      code: "AUTH_INVALID",
      title: "账号授权已失效",
      reason: "当前账号授权无法刷新，可能已过期或被撤销",
      action: "到账号管理更新该账号的授权，测试通过后重试",
      stage: "authorizing",
    };
  }
  return {
    code: "PROCESS_FAILED",
    title: generic ? "处理程序异常退出" : task.error && task.error.length <= 80 && !task.error.includes("\n") ? task.error : "任务未能完成",
    reason: evidence ? "当前步骤未完成，具体原因以原始错误为准。" : "记录未包含原始错误，暂时无法确定具体原因。",
    action: "展开原始错误核对失败步骤；仍无法判断时，复制诊断信息用于排查。",
    stage: task.progress?.stage,
    detail: youtubeSafeDiagnostic(evidence),
  };
}

export function youtubeFailureEvidence(logs?: string | null): string {
  const attempt = (logs ?? "").split("开始 / 恢复任务").pop()?.trim() ?? "";
  const trace = attempt.split("Traceback (most recent call last):").pop() ?? "";
  if (attempt.includes("Traceback (most recent call last):")) {
    const lines = trace.split("\n");
    const index = lines.findIndex(line => line.trim() && !/^\s/.test(line));
    if (index >= 0) return lines.slice(index).join("\n").trim();
  }
  return attempt.split("\n").filter(line => line.trim() &&
    !/^(?:\s*at\s+.*:\d+:\d+\)?\s*$|DRAMAVOX_EVENT |\[(?:开始|完成|失败|进度|媒体工具)\])/.test(line)).pop()?.trim() ?? "";
}

export function youtubeSafeDiagnostic(value: string): string {
  return value.replace(/(Bearer\s+)\S+/gi, "$1[已隐藏]")
    .replace(/(["']?(?:access_token|refresh_token|client_secret|authorization|password|token)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,}\]]+)/gi, "$1[已隐藏]")
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, "$1[已隐藏]@")
    .replace(/(https?:\/\/[^\s?]+)\?[^\s]+/gi, "$1?[已隐藏]");
}

export function youtubeFailureObservation(failure: YoutubeTaskFailure): string {
  const detail = failure.detail ?? "";
  if (failure.code === "NETDISK_ARCHIVE_FAILED" || failure.code === "NETDISK_ARCHIVE_PASSWORD") {
    return detail.match(/(?:网盘解压失败：|压缩包需要独立的解压密码：)[^\r\n]+/)?.[0].trim() || failure.title;
  }
  if (failure.code === "NVIDIA_ACCELERATION_UNAVAILABLE") {
    return detail.match(/\[NVIDIA_ACCELERATION_UNAVAILABLE\]\s*([^\r\n]+)/)?.[1] || failure.title;
  }
  if (failure.code === "DEMUCS_FAST_FAIL") return "本机 Demucs 进程在处理音频时被 Windows 终止。";
  if (failure.code === "NETDISK_STATUS_UNAVAILABLE") {
    if (detail.includes("Runtime.enable")) return "连接网盘窗口时，客户端未及时响应，应用没能读取下载列表。";
    return "应用多次尝试读取网盘下载列表，仍无法确认这次下载的进度。";
  }
  if (failure.code === "NETDISK_BRIDGE_TIMEOUT") {
    return detail.match(/\[NETDISK_BRIDGE_TIMEOUT\]\s*([^\r\n]+)/)?.[1]
      ?? "下载素材时，YouTube 任务没有及时收到本机网盘模块的回复。";
  }
  const tool = detail.match(/\b(ffprobe|ffmpeg)(?:\.exe)?\b/i)?.[1];
  const seconds = detail.match(/timed out after ([\d.]+) seconds|等待上限\s*([\d.]+)\s*秒/i);
  const files = [...detail.matchAll(/['"]([^'"\r\n]+\.(?:mp4|mov|mkv|webm|avi|m4v|wav))['"]/gi)];
  const file = files[files.length - 1]?.[1].split(/[\\/]/).pop();
  if (["MEDIA_PROBE_TIMEOUT", "MEDIA_PROCESS_TIMEOUT"].includes(failure.code)) {
    const verb = failure.code === "MEDIA_PROCESS_TIMEOUT" ? "处理" : "检查";
    return `${tool ?? "媒体工具"}${file ? ` ${verb}「${file}」` : `${verb}本地视频`}${seconds ? `超过 ${seconds[1] ?? seconds[2]} 秒` : "超过等待上限"}，${verb}未完成。`;
  }
  return youtubeFailureEvidence(detail) || "本次记录未保存原始错误，无法确认具体原因。";
}
