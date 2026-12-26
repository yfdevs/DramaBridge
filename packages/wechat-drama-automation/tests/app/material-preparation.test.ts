import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile, copyFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { resolveFfmpegExecutablePath, resolveFfprobeExecutablePath } from "@dramabridge/media-assets";
import { splitEditingSeries } from "../../../video-separation/src/index.ts";
import { prepareWechatMaterials, type MaterialCheckpoint, type MaterialHost } from "../../src/app/material-preparation.ts";
import { MaterialWorker } from "../../src/app/material-worker.ts";
import { startWechatVideoRuntime } from "../../src/app/runtime.ts";
import { configureWechatVideoRuntimeSettings } from "../../src/shared/runtime-settings.ts";

const task = { accountTaskId: 3, videoAccountId: "wx", originalTitle: "测试剧", shareText: "link", episodeCount: 2 };
const signal = new AbortController().signal;
const noop = () => {};
async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), "wx-prep-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "wechat-video", task.originalTitle);
  const original = path.join(folder, "第1集.mp4");
  const jobs = new Map<string, MaterialCheckpoint>();
  const calls = { download: 0, split: 0, studio: 0 };
  const host: MaterialHost = {
    root, imageCache: root, requiredImages: 1,
    load: key => structuredClone(jobs.get(key)),
    save: (key, value) => jobs.set(key, structuredClone(value)),
    classifyLocally: async file => file.endsWith("a.png") ? "juchuang" : "jianying",
    async download(request) {
      calls.download++;
      assert.equal(request.localEpisodeVideoRoot, path.dirname(folder));
      assert.equal(request.shareText, "link");
      const ffmpeg = resolveFfmpegExecutablePath();
      const render = (src: string, output: string, ...args: string[]) => execFileSync(ffmpeg,
        ["-v", "error", "-f", "lavfi", "-i", src, ...args, output], { windowsHide: true });
      render("color=s=96x128:r=5:d=130", original, "-c:v", "libx264");
      await copyFile(original, path.join(folder, "第2集.mp4"));
      render("color=red:s=192x108", path.join(folder, "a.png"), "-frames:v", "1");
      render("color=blue:s=192x108", path.join(folder, "b.png"), "-frames:v", "1");
      await writeFile(path.join(folder, "说明.txt"), "keep");
    },
    async split(dir, episodes, progress) {
      calls.split++;
      const first = await splitEditingSeries(dir, episodes, 61, 4, progress, progress);
      return [...first.outputs, ...(await first.background!).outputs];
    },
    async studio(dir, clips, _log, _signal, resume) {
      calls.studio++;
      assert.deepEqual(clips, [1,2,3,4].map(i => path.join(dir, "episodes", "第" + i + "集.mp4")));
      await assert.rejects(readFile(original), { code: "ENOENT" });
      assert.equal(await readFile(path.join(folder, "说明.txt"), "utf8"), "keep");
      const erased = path.join(folder, "erased");
      if (calls.studio === 1) {
        await mkdir(erased);
        for (const clip of clips) await copyFile(clip, path.join(erased, path.basename(clip)));
        await resume.onErased(erased);
        throw new Error("模拟录屏中断");
      }
      assert.equal(resume.erasedFolder, erased);
      const video = path.join(folder, "录屏.mp4");
      const screenshots = [0,1,2,3,4].map(i => path.join(folder, "剧创_" + i + ".png"));
      for (const file of [...screenshots, video]) await writeFile(file, "fixture");
      return { video, screenshots };
    },
  };
  return { host, original, folder, calls, run: () => prepareWechatMaterials(task, host, noop, signal) };
}

test("整剧跨集切为四段加尾段，剪映单独计数，录屏失败可直接续做", async t => {
  const { run, folder, calls } = await fixture(t);
  await assert.rejects(run(), /模拟录屏中断/);
  const result = await run();
  assert.equal(result.episodeVideos.length, 5);
  assert.deepEqual(result.episodeVideos.map(file => Number(execFileSync(resolveFfprobeExecutablePath(),
    ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], { encoding: "utf8" }))),
    [61, 61, 61, 61, 16]);
  assert.deepEqual(await readFile(result.jianying[0]), await readFile(path.join(folder, "b.png")));
  assert.deepEqual(await run(), result);
  assert.deepEqual(calls, { download: 1, split: 1, studio: 2 });
});

test("缺片或切片过程中源文件变化时不删除原集", async t => {
  const { host, original, run, calls } = await fixture(t);
  host.split = async () => [];
  await assert.rejects(run(), /路径或顺序异常/);
  assert.ok((await readFile(original)).length);
  host.download = async () => {};
  host.split = async dir => {
    const staging = path.join(dir, "split-61s");
    await mkdir(staging);
    await writeFile(original, "changed");
    return Promise.all([1,2,3,4].map(async i => {
      const file = path.join(staging, "第" + i + "集.mp4");
      await writeFile(file, "cut");
      return file;
    }));
  };
  await assert.rejects(run(), /原视频已变化/);
  assert.equal(await readFile(original, "utf8"), "changed");
  assert.equal(calls.studio, 0);
});

test("缺剪映图时不切片，切片中停止时不删除原集", async t => {
  const { host, original, calls, run } = await fixture(t);
  host.requiredImages = 2;
  await assert.rejects(run(), /剪映截图不足/);
  assert.equal(calls.split, 0);
  host.requiredImages = 1;
  host.download = async () => {};
  const controller = new AbortController();
  host.split = async (_folder, _episodes, progress) => {
    controller.abort();
    progress("完成一段");
    return [];
  };
  await assert.rejects(prepareWechatMaterials(task, host, noop, controller.signal), { name: "AbortError" });
  assert.ok((await readFile(original)).length);
  assert.equal(calls.studio, 0);
});

test("已有同名目录未经登记时拒绝覆盖", async t => {
  const { folder, original, run, calls } = await fixture(t);
  await mkdir(folder, { recursive: true });
  await writeFile(original, "user");
  await assert.rejects(run(), /未登记/);
  assert.equal(calls.download, 0);
  assert.equal(await readFile(original, "utf8"), "user");
});

test("仅读取选中账号 READY 任务，详情补链接，同版本不重复领取或回传", async t => {
  const { host } = await fixture(t);
  const urls: string[] = [];
  const row = { id: 3, videoAccountId: "wx", originalTitle: "测试剧", dramaId: 12, rpaStatus: "READY" };
  const server = createServer((req, res) => {
    urls.push(req.url!);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ code: 0, data: req.method === "POST"
      ? { total: 3, data: [row, { ...row, id: 4, videoAccountId: "other" }, { ...row, id: 5, rpaStatus: "SUCCESS" }] }
      : { dataJson: { playlet: { baiduPanResourceLink: "link", episodeCount: 2 } } } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); configureWechatVideoRuntimeSettings(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  configureWechatVideoRuntimeSettings({ apiBaseUrl: "http://127.0.0.1:" + address.port, runDataDir: host.root });
  const downloads: string[] = [];
  host.download = async request => { downloads.push(request.shareText); throw new Error("fixture"); };
  const worker = new MaterialWorker(host);
  for (let i = 0; i < 2; i++) await worker.scan("wx", signal, () => true);
  assert.deepEqual(downloads, ["link"]);
  assert.deepEqual(urls, ["/dramaAiRpa/accountTask/page", "/dramaAiRpa/detail/12", "/dramaAiRpa/accountTask/page"]);
});

test("从视频号启动服务只准备材料，任务含链接时不再查询详情", async t => {
  const { host } = await fixture(t);
  const urls: string[] = [];
  const server = createServer((req, res) => {
    urls.push(req.url!);
    const record = req.url?.includes("videoAccountConfig")
      ? { videoAccountId: "wx", videoAccountName: "测试号", status: "ON" }
      : { ...task, id: 3, rpaStatus: "READY", rpaPayloadJson: JSON.stringify({ baiduPanResourceLink: "link", episodeCount: 2 }) };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ code: 0, data: { total: 1, data: [record] } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.close(); configureWechatVideoRuntimeSettings(); });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const downloaded = Promise.withResolvers<string>();
  host.download = async request => { downloaded.resolve(request.shareText); throw new Error("fixture"); };
  const runtime = await startWechatVideoRuntime({
    settings: { apiBaseUrl: "http://127.0.0.1:" + address.port, selectedVideoAccountIds: "wx", runDataDir: host.root },
    materialHost: host,
  });
  const timer = setTimeout(() => downloaded.reject(new Error("未触发材料下载")), 5000);
  try {
    assert.equal(await downloaded.promise, "link");
  } finally {
    clearTimeout(timer);
    await runtime.stop();
  }
  assert.deepEqual(urls, ["/dramaAiRpa/videoAccountConfig/page", "/dramaAiRpa/accountTask/page"]);
});
