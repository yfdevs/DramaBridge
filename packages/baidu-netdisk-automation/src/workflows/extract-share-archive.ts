type Entry = Record<string, any>;

/** Runs in the authenticated Baidu page. Only a successful task publishes a reusable result. */
export async function extractBaiduShareArchive(source: Entry, o: {
  token: string; shareId: string; name: string;
  create: (dir: string, name: string) => Promise<Entry>;
  list: (dir: string, refresh?: boolean) => Promise<Entry[]>;
  transfer: (source: Entry, dest: string) => Promise<{ item: Entry }>;
  request: (url: string, init?: RequestInit) => Promise<Entry>;
  wait: (ms: number) => Promise<void>;
}) {
  const cache = await o.create("/", "DramaBridge云解压");
  const key = [o.shareId, source.fs_id ?? source.fsid ?? source.id, source.md5 || source.server_mtime || source.mtime || 0, source.size].join("-");
  if (!/^[a-zA-Z0-9-]+$/.test(key)) throw new Error("压缩包缺少有效文件标识");
  const job = await o.create(cache.path, key);
  const entries = await o.list(job.path, true);
  let output = entries.find(e => Number(e.isdir) === 1 && e.server_filename.startsWith("解压-")
    && entries.some(marker => Number(marker.isdir) === 1 && marker.server_filename === "完成-" + e.fs_id));
  if (output) {
    console.log("[baidu-transfer] 复用已解压目录：" + o.name);
  } else {
    const archive = (await o.transfer(source, job.path)).item;
    output = await o.create(job.path, "解压-" + crypto.randomUUID());
    const params = new URLSearchParams({ bdstoken: o.token, channel: "chunlei", web: "1", app_id: "250528", clienttype: "0" });
    const check = (data: Entry) => {
      const code = Number(data.errno ?? 0) || Number(data.task_errno ?? 0) || Number(data.error_code ?? 0);
      if (code === 31180) throw new Error("压缩包需要独立的解压密码：" + o.name);
      if (code || data.status === "failed") throw new Error("网盘解压失败：" + o.name + "；errno=" + code + " " + (data.show_msg || data.errmsg || ""));
    };
    console.log("[baidu-transfer] 开始云解压：" + o.name);
    const submit = await o.request("/api/zipfile/copy?" + params, {
      method: "POST", body: new URLSearchParams({ path: archive.path, subpath: "[]", topath: output.path,
        type: "unzip", cid: "0", passwd: "", size: "0", isdir: "1", block_list: "[]", method: "post" }),
    });
    check(submit);
    if (!submit.taskid) throw new Error("网盘解压未返回任务 ID：" + o.name);
    params.set("taskid", String(submit.taskid));
    const deadline = Date.now() + 8 * 60_000;
    for (;;) {
      const state = await o.request("/api/taskquery?" + params);
      check(state);
      if (state.status === "success") break;
      if (Date.now() >= deadline) throw new Error("等待网盘解压超时，任务 ID=" + submit.taskid);
      await o.wait(2000);
    }
    if (!(await o.list(output.path, true)).length) throw new Error("网盘解压结果为空：" + o.name);
    await o.create(job.path, "完成-" + output.fs_id);
    console.log("[baidu-transfer] 云解压完成：" + o.name);
  }
  const children = await o.list(output.path, true);
  if (!children.length) throw new Error("找不到已解压素材：" + o.name);
  return children.length === 1 && Number(children[0].isdir) === 1 ? children[0]
    : { ...output, server_filename: o.name.replace(/[.](zip|rar|7z)$/i, "") };
}
