type Entry = Record<string, any>;

/** Runs in the authenticated Baidu page. Only a successful task publishes a reusable result. */
export async function extractBaiduShareArchive(source: Entry, o: {
  allowLocal?: boolean;
  token: string; shareId: string; name: string;
  create: (dir: string, name: string) => Promise<Entry>;
  list: (dir: string, refresh?: boolean) => Promise<Entry[]>;
  transfer: (source: Entry, dest: string) => Promise<{ item: Entry }>;
  request: (url: string, init?: RequestInit) => Promise<Entry>;
  wait: (ms: number) => Promise<void>;
}): Promise<Entry> {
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
    try {
      output = await o.create(job.path, "解压-" + crypto.randomUUID());
      const params = new URLSearchParams({ bdstoken: o.token, channel: "chunlei", web: "1", app_id: "250528", clienttype: "0" });
      const check = (data: Entry, step: string) => {
        const code = Number(data.errno ?? 0) || Number(data.task_errno ?? 0) || Number(data.error_code ?? 0);
        if (code === 31180) throw new Error("压缩包需要独立的解压密码：" + o.name);
        if (code || data.status === "failed") {
          const message = [data.show_msg, data.errmsg, data.error_msg, data.task_errmsg, data.message]
            .find(value => typeof value === "string" && value.trim());
          throw new Error("网盘解压失败：" + o.name + "；errno=" + code + "；步骤=" + step
            + (message ? "；网盘提示=" + message.slice(0, 300) : ""));
        }
      };
      console.log("[baidu-transfer] 开始云解压：" + o.name);
      // copy expects paths inside the archive, not an empty selection. Listing also
      // lets Baidu prepare the archive before the extraction is submitted.
      const subpaths: string[] = [];
      const limit = 100;
      for (let start = 0; ; start += limit) {
        const listingParams = new URLSearchParams(params);
        for (const [key, value] of Object.entries({ path: archive.path, subpath: "/", passwd: "", start: String(start), limit: String(limit) })) {
          listingParams.set(key, value);
        }
        const listing = await o.request("/api/zipfile/list?" + listingParams);
        check(listing, "读取压缩包目录");
        if (!Array.isArray(listing.list)) throw new Error("网盘未返回压缩包文件列表：" + o.name);
        for (const entry of listing.list) {
          if (typeof entry.file_name !== "string" || !entry.file_name.length) {
            throw new Error("压缩包文件缺少有效路径：" + o.name);
          }
          const path = "/" + entry.file_name.replace(/^\/+/, "");
          if (subpaths.includes(path)) throw new Error("压缩包文件列表分页重复：" + o.name);
          subpaths.push(path);
        }
        if (listing.list.length < limit) break;
      }
      if (!subpaths.length) throw new Error("压缩包内容为空：" + o.name);
      const submit = await o.request("/api/zipfile/copy?" + params, {
        method: "POST", body: new URLSearchParams({ path: archive.path, subpath: JSON.stringify(subpaths), topath: output.path,
          type: "unzip", passwd: "" }),
      });
      check(submit, "提交云解压");
      if (!submit.taskid) throw new Error("网盘解压未返回任务 ID：" + o.name);
      params.set("taskid", String(submit.taskid));
      const deadline = Date.now() + 8 * 60_000;
      for (;;) {
        const state = await o.request("/api/taskquery?" + params);
        check(state, "查询云解压结果");
        if (state.status === "success") break;
        if (Date.now() >= deadline) throw new Error("等待网盘解压超时，任务 ID=" + submit.taskid);
        await o.wait(2000);
      }
      if (!(await o.list(output.path, true)).length) throw new Error("网盘解压结果为空：" + o.name);
      await o.create(job.path, "完成-" + output.fs_id);
      console.log("[baidu-transfer] 云解压完成：" + o.name);
    } catch (error) {
      if (!o.allowLocal || String(error).includes("独立的解压密码")) throw error;
      console.log("[baidu-transfer] 云解压未完成，下载原包后本地解压：" + String(error));
      return { localArchive: archive };
    }
  }
  const children = await o.list(output.path, true);
  if (!children.length) throw new Error("找不到已解压素材：" + o.name);
  return children.length === 1 && Number(children[0].isdir) === 1 ? children[0]
    : { ...output, server_filename: o.name.replace(/[.](zip|rar|7z)$/i, "") };
}
