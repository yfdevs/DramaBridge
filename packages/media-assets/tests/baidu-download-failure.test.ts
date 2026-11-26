import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { ensureBaiduNetdiskEpisodeVideos } from "../src/baidu-netdisk.js";
import { isNonRetryableBaiduNetdiskResourceError } from "../src/index.js";

test("native download failures are reported immediately instead of waiting for timeout", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-download-error-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const downloaded = path.join(root, "download");
  await mkdir(downloaded);
  let polls = 0;
  await assert.rejects(ensureBaiduNetdiskEpisodeVideos({
    shareText: "https://pan.baidu.com/s/test", resourceName: "失败测试", localEpisodeVideoRoot: path.join(root, "output"),
    episodeCount: 1, requiredPosterImages: 0, timeoutMs: 5000, pollIntervalMs: 1,
    downloadShare: async () => ({ share: { link: "https://pan.baidu.com/s/test", pwd: "", name: "失败测试" }, localPath: downloaded, completed: false, skippedExisting: false }),
    getDownloadTaskStatus: async () => {
      polls++;
      return { found: true, localPath: downloaded, status: "5", completed: false, tasks: [] };
    },
  }), /\[download-task-failed\].*剩余空间/);
  assert.equal(polls, 1);
});

test("disk-full and native failure errors stop automatic download retries", () => {
  for (const message of ["[BAIDU_NETDISK_DISK_FULL] 空间不足", "[BAIDU_NETDISK_CLOUD_FULL] 百度网盘云端空间不足", "[download-task-failed] 失败", "ENOSPC: write"]) {
    assert.equal(isNonRetryableBaiduNetdiskResourceError(new Error(message)), true);
  }
});
