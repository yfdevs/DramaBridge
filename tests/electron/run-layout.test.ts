import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { accountRunPaths, assetPaths, coverPath, runPaths } from "@dramabridge/file-utils";
import { checkedRepairRun } from "../../electron/platforms/pinduoduo-drama/repair-assets";
import { preparePlatformRunDirectory } from "../../electron/platforms/shared/run-migration";

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "drama-layout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function seed(file: string, text = "original") {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text);
}

test("run paths use local dates and one encoded account segment without creating empty directories", async t => {
  const root = path.join(await fixture(t), "wechat-drama");
  const account = accountRunPaths(root, "自建/1");
  const id = encodeURIComponent("自建/1");
  assert.equal(account.userDataDir, path.join(root, "auth", "accounts", id, "chromium-profile"));
  assert.equal(account.credentialStatePath, path.join(root, "auth", "accounts", id, "storage-state.json"));
  assert.equal(account.assetDownloadDir, path.join(root, "assets", id));
  assert.equal(runPaths(root, new Date(2026, 0, 2, 0, 5)).logFilePath, path.join(root, "logs", "app-2026-01-02.json"));
  assert.throws(() => accountRunPaths(root, ".."));
  assert.equal(existsSync(root), false);
});

test("WeChat migrates accounts without combining credentials or overwriting new profiles", async t => {
  const root = path.join(await fixture(t), "wechat-drama");
  const old = path.join(root, "auth", "channels");
  await seed(path.join(old, "first", "storage-state.json"));
  await seed(path.join(old, "second", "storage-state.json"));
  const second = accountRunPaths(root, "second");
  await seed(second.credentialStatePath, "new");
  preparePlatformRunDirectory("wechat-drama", root);
  preparePlatformRunDirectory("wechat-drama", root);
  assert.equal(await readFile(accountRunPaths(root, "first").credentialStatePath, "utf8"), "original");
  assert.equal(await readFile(second.credentialStatePath, "utf8"), "new");
  assert.equal(await readFile(path.join(old, "second", "storage-state.json"), "utf8"), "original");
});

test("TikTok moves its default browser and state together, YouTube retains independent profiles", async t => {
  const parent = await fixture(t);
  const root = path.join(parent, "tiktok-drama");
  await seed(path.join(root, "auth", "chromium-profile", "Default", "Preferences"));
  await seed(path.join(root, "auth", "storage-state.json"));
  preparePlatformRunDirectory("tiktok-drama", root);
  assert.equal(await readFile(accountRunPaths(root).credentialStatePath, "utf8"), "original");
  assert.equal(await readFile(path.join(accountRunPaths(root).userDataDir, "Default", "Preferences"), "utf8"), "original");
  const youtube = path.join(parent, "youtube-drama");
  const profile = path.join(youtube, "browser-profiles-v2", "default", "Default", "Preferences");
  await seed(profile);
  preparePlatformRunDirectory("youtube-drama", youtube);
  assert.equal(await readFile(profile, "utf8"), "original");
  assert.equal(existsSync(runPaths(youtube).authDir), false);
});

test("existing AI covers remain reusable, new covers use dimensions", async t => {
  const root = path.join(await fixture(t), "baidu-drama");
  const account = accountRunPaths(root, "u");
  const legacyName = "baidu-cover-landscape-1280x720.jpg";
  await seed(path.join(account.assetDownloadDir, "ai-cover-cache", "hash", legacyName));
  preparePlatformRunDirectory("baidu-drama", root);
  const dir = path.join(assetPaths(account.assetDownloadDir).generatedCovers, "hash");
  const size = { width: 1280, height: 720 };
  assert.equal(await readFile(coverPath(dir, size, legacyName), "utf8"), "original");
  assert.equal(coverPath(dir, size), path.join(dir, "cover-1280x720.jpg"));
});

test("migration refuses a linked destination and never writes through it", async t => {
  const parent = await fixture(t);
  const root = path.join(parent, "meituan-drama");
  const outside = path.join(parent, "unrelated");
  await mkdir(outside);
  const old = path.join(root, "remote-upload-assets", "u", "cover.jpg");
  await seed(old);
  await symlink(outside, path.join(root, "assets"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => preparePlatformRunDirectory("meituan-drama", root), /链接/);
  assert.equal(await readFile(old, "utf8"), "original");
  assert.equal(existsSync(path.join(outside, "u")), false);
});

test("platform migrations retain file contents, preserve unrelated siblings and stay inside their root", async t => {
  const parent = await fixture(t);
  const cases = [
    ["wechat-miniprogram-drama", "auth/baidu-direct-upload/Default/Preferences", "auth/services/baidu-direct-upload/chromium-profile/Default/Preferences"],
    ["wechat-miniprogram-drama", "assets/catalog-mp4/clip.mp4", "assets/default/catalog-mp4/clip.mp4"],
    ["wechat-drama", "remote-upload-assets/test-contract/1.pdf", "assets/default/test-contract/1.pdf"],
    ["wechat-drama", "media-cache/video-transcodes/a.mp4", "cache/video-transcodes/a.mp4"],
    ["meituan-drama", "remote-upload-assets/user/covers/a.jpg", "assets/user/covers/a.jpg"],
    ["douyin-drama", "assets/u/poster-upload/cover.jpg", "assets/u/covers/cover.jpg"],
    ["kuaishou-drama", "assets/u/ai-cover/hash/old.jpg", "assets/u/generated-covers/hash/old.jpg"],
    ["qq-drama", "assets/u/poster-upload/secondary/hash/generation.json", "assets/u/generated-covers/hash/generation.json"],
    ["weibo-drama", "assets/u/42/episode-1080p/1.mp4", "assets/u/tasks/42/video-transcodes/1.mp4"],
    ["taobao-drama", "assets/u/taobao-cover-source/1/cover.jpg", "assets/u/downloads/covers/1/cover.jpg"],
    ["iqiyi-drama", "assets/u/ai-landscape-covers/key/old.jpg", "assets/u/generated-covers/key/old.jpg"],
    ["tencent-huolong-drama", "assets/u/compatible-videos/1.mp4", "assets/u/video-transcodes/1.mp4"],
    ["baidu-netdisk", "media-cache/video-transcodes/2.mp4", "cache/video-transcodes/2.mp4"],
    ["pinduoduo-drama", "repair-videos/10.mp4", "output/repair-videos/10.mp4"],
  ] as const;
  for (const [platform, previous] of cases) {
    await seed(path.join(parent, platform, previous));
    await seed(path.join(parent, platform, "unrelated", "important"));
  }
  for (const [platform, previous, current] of cases) {
    const dir = path.join(parent, platform);
    preparePlatformRunDirectory(platform, dir);
    assert.equal(await readFile(path.join(dir, current), "utf8"), "original", current);
    assert.equal(existsSync(path.join(dir, previous)), false);
    assert.equal(await readFile(path.join(dir, "unrelated", "important"), "utf8"), "original");
  }
});

test("Pinduoduo accepts a historical report only under its original task library", async t => {
  const root = path.join(await fixture(t), "pinduoduo-drama");
  const old = path.join(root, "script-ai-output", "改剧资产", "剧名", "第1集", "第01次分析", "过程文件");
  await seed(path.join(old, "视频编号.txt"), "123");
  preparePlatformRunDirectory("pinduoduo-drama", root);
  const output = path.join(root, "output", "script-ai");
  assert.equal(await checkedRepairRun(output, "123", old), old);
  await assert.rejects(checkedRepairRun(output, "456", old));
});
