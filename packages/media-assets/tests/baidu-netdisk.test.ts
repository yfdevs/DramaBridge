import sharp from "sharp";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test, { type TestContext } from "node:test";

import {
  ensureBaiduNetdiskEpisodeVideos,
  resolveBaiduNetdiskAssetCompletionRequirements,
} from "../src/baidu-netdisk.js";
import {
  isNonRetryableBaiduNetdiskResourceError,
  isOwnershipDirectoryName,
  listLocalOwnershipMaterials,
} from "../src/index.js";

const posterFixture = (background: string) => sharp({ create: { width: 64, height: 96, channels: 3, background } }).png().toBuffer();

test("combines original and standard cover folders without counting duplicate copies as extra remote assets", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mixed-poster-completion-"));
  assert.ok(path.resolve(root).startsWith(path.resolve(tmpdir()) + path.sep));
  const resourceName = "混合封面";
  const original = path.join(root, resourceName, "封面和工程文件");
  const standard = path.join(root, resourceName, "海报封面");
  try {
    await mkdir(original, { recursive: true });
    await mkdir(standard, { recursive: true });
    await writeFile(path.join(original, "封面A.png"), await posterFixture("red"));
    await writeFile(path.join(standard, "封面A.png"), await posterFixture("red"));
    const run = () => ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test", resourceName, localEpisodeVideoRoot: root,
      episodeCount: 0, downloadEpisodeVideos: false, forceAssetDownload: true,
      requireAllDiscoveredAssets: true, stableCompletePolls: 1, pollIntervalMs: 1, timeoutMs: 100,
      downloadShare: async () => ({
        share: { link: "https://pan.baidu.com/s/test", pwd: "", name: resourceName },
        localPath: path.join(root, resourceName), downloadRoot: root,
        expectedPosterImages: 2, completed: false, skippedExisting: false,
      }),
    });
    await assert.rejects(run(), /超时|不完整|未完成/);
    await writeFile(path.join(standard, "封面B.png"), await posterFixture("blue"));
    assert.equal((await run()).completed, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a cleaned platform material folder is downloaded again instead of reusing completion", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "material-auto-redownload-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const targetRoot = path.join(root, "materials");
  const resourceName = "清理后自动重下";
  const source = path.join(root, "native-download");
  let downloads = 0;
  const run = () => ensureBaiduNetdiskEpisodeVideos({
    shareText: "https://pan.baidu.com/s/test", resourceName, localEpisodeVideoRoot: targetRoot,
    episodeCount: 2, downloadEpisodeVideos: true, downloadAssetMaterials: false,
    requiredOwnership: { minimumImages: 0 }, requiredOwnershipFiles: 0, requiredPosterImages: 0,
    requiredAiProductionProofFiles: 0, stableCompletePolls: 1, pollIntervalMs: 1, timeoutMs: 3000,
    downloadShare: async () => {
      downloads++;
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "第1集.mp4"), "video 1");
      await writeFile(path.join(source, "第2集.mp4"), "video 2");
      return { share: { link: "https://pan.baidu.com/s/test", pwd: "", name: resourceName }, localPath: source, completed: true, skippedExisting: false };
    },
    getDownloadTaskStatus: async () => ({ found: true, localPath: source, completed: true, tasks: [] }),
  });
  assert.equal((await run()).completed, true);
  assert.equal(downloads, 1);
  assert.equal((await run()).skippedExisting, true);
  await rm(path.join(targetRoot, resourceName), { recursive: true, force: true });
  assert.equal((await run()).completed, true);
  assert.equal(downloads, 2);
});

test("a restarted material check reuses local episodes while waiting for missing metadata", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "baidu-restart-assets-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourceName = "重启测试剧";
  const localPath = path.join(root, resourceName);
  const downloadRoot = path.join(root, "temporary");
  const metadata = path.join(downloadRoot, resourceName, "剧情资料");
  await mkdir(localPath);
  await writeFile(path.join(localPath, "第1集.mp4"), "video");
  let statusChecks = 0;
  const result = await ensureBaiduNetdiskEpisodeVideos({
    shareText: "https://pan.baidu.com/s/test", resourceName, localEpisodeVideoRoot: root,
    episodeCount: 3, episodeDownloadLimit: 1, requiredMetadataTextFiles: 1,
    requireAllDiscoveredAssets: true, pollIntervalMs: 1, stableCompletePolls: 1, timeoutMs: 3000,
    downloadShare: async request => {
      assert.equal(request.downloadEpisodeVideos, false);
      assert.equal(request.episodeDownloadLimit, undefined);
      assert.equal(request.expectedMetadataTextFiles, 1);
      return { share: { link: request.shareText, pwd: "", name: resourceName }, downloadRoot,
        remoteMetadata: { files: [], textFiles: [], roots: [{ path: "/剧情资料" }] },
        localPath: path.join(downloadRoot, resourceName), completed: false, skippedExisting: false };
    },
    getDownloadTaskStatus: async request => {
      assert.equal(request.targetNames, undefined);
      statusChecks++;
      await mkdir(metadata, { recursive: true });
      await writeFile(path.join(metadata, "简介.txt"), "description");
      return { found: true, completed: true, localPath: path.join(downloadRoot, resourceName), tasks: [] };
    },
  });
  assert.equal(statusChecks, 1);
  assert.equal(result.episodeCount, 1);
  assert.equal(result.completed, true);
});

test("poster-only upload requirements fetch only the missing poster, then reuse it on restart", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "baidu-missing-poster-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourceName = "封面补齐测试";
  const resourceDir = path.join(root, resourceName);
  const incoming = path.join(root, "incoming", resourceName);
  await mkdir(resourceDir);
  await writeFile(path.join(resourceDir, "第1集.mp4"), "video");
  let downloads = 0;
  const run = () => ensureBaiduNetdiskEpisodeVideos({
    shareText: "test", resourceName, localEpisodeVideoRoot: root, episodeCount: 1,
    requiredPosterImages: 1, stableCompletePolls: 1, pollIntervalMs: 1, timeoutMs: 5000,
    downloadShare: async request => {
      downloads++;
      assert.equal(request.downloadEpisodeVideos, false);
      assert.equal(request.expectedPosterImages, 1);
      assert.equal(request.expectedOwnershipFiles, 0);
      assert.equal(request.expectedAiProductionProofFiles, 0);
      assert.equal(request.expectedMetadataTextFiles, 0);
      const covers = path.join(incoming, "海报封面");
      await mkdir(covers, { recursive: true });
      await writeFile(path.join(covers, "海报.png"), await posterFixture("red"));
      return { share: { link: "test", pwd: "", name: resourceName }, localPath: path.join(incoming, "视频"),
        completed: true, skippedExisting: false };
    },
  });
  assert.equal((await run()).completed, true);
  assert.equal((await run()).skippedExisting, true);
  assert.equal(downloads, 1);
});

test("an unknown episode count is checked remotely before reusing a complete local sequence", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "baidu-inferred-reuse-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourceName = "自动识别测试";
  await mkdir(path.join(root, resourceName));
  await writeFile(path.join(root, resourceName, "第1集.mp4"), "video");
  const result = await ensureBaiduNetdiskEpisodeVideos({
    shareText: "test", resourceName, localEpisodeVideoRoot: root, inferEpisodeCount: true,
    downloadAssetMaterials: false, stableCompletePolls: 1, pollIntervalMs: 1, timeoutMs: 1000,
    downloadShare: async request => {
      assert.equal(request.inferEpisodeCount, true);
      assert.deepEqual(request.localEpisodeIndexes, [1]);
      return { share: { link: "test", pwd: "", name: resourceName }, inferredEpisodeCount: 1,
        reusedEpisodeIndexes: [1], localPath: path.join(root, "temporary", resourceName),
        completed: false, skippedExisting: false };
    },
  });
  assert.equal(result.completed, true);
  assert.equal(result.episodeCount, 1);
});

test("a fresh sparse task combines an existing episode with the downloaded one and preserves other episodes", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "baidu-partial-task-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourceName = "补集测试";
  const library = path.join(root, resourceName);
  const incoming = path.join(root, "incoming", resourceName);
  await mkdir(library);
  await writeFile(path.join(library, "第1集.mp4"), "one");
  await writeFile(path.join(library, "第2集.mp4"), "two");
  let submissions = 0;
  const run = () => ensureBaiduNetdiskEpisodeVideos({
    shareText: "test", resourceName, localEpisodeVideoRoot: root,
    episodeCount: 3, episodeDownloadNumbers: [2, 3], downloadAssetMaterials: false,
    stableCompletePolls: 1, pollIntervalMs: 1, timeoutMs: 2000,
    downloadShare: async request => {
      submissions++;
      assert.deepEqual(request.localEpisodeIndexes, [2]);
      await mkdir(incoming, { recursive: true });
      await writeFile(path.join(incoming, "第3集.mp4"), "three");
      return { share: { link: "test", pwd: "", name: resourceName }, localPath: incoming,
        completed: false, skippedExisting: false, reusedEpisodeIndexes: [2], episodeTaskNames: ["第3集.mp4"],
        remoteVideos: { files: [{ index: 3, path: "/第3集.mp4", name: "第3集.mp4", size: 5 }] } };
    },
  });
  assert.equal((await run()).completed, true);
  assert.ok((await readdir(library)).includes("第1集.mp4"));
  assert.equal((await run()).skippedExisting, true);
  assert.equal(submissions, 1);
});

test("native byte totals report full-scale download percentages, including zero and completion", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-progress-"));
  const downloaded = path.join(root, "download");
  const percentages: Array<number | undefined> = [];
  let checks = 0;
  try {
    await mkdir(downloaded, { recursive: true });
    await ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test", resourceName: "下载进度测试", localEpisodeVideoRoot: path.join(root, "output"),
      episodeCount: 1, requiredPosterImages: 0, timeoutMs: 5000, pollIntervalMs: 1, stableCompletePolls: 1,
      downloadShare: async () => ({
        share: { link: "https://pan.baidu.com/s/test", pwd: "", name: "下载进度测试" },
        localPath: downloaded, completed: false, skippedExisting: false,
      }),
      getDownloadTaskStatus: async () => {
        checks++;
        if (checks >= 3) await writeFile(path.join(downloaded, "第1集.mp4"), "video");
        return { found: true, localPath: downloaded, completed: checks >= 3, tasks: [],
          size: 4768412310, finishSize: checks === 1 ? 0 : checks === 2 ? 1911338651 : 4768412310 };
      },
      onProgress: progress => {
        if (progress.phase === "downloading") percentages.push(progress.progressPercent);
      },
    });
    assert.deepEqual(percentages.slice(0, 3), [0, 40.1, 100]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("expired and deleted Baidu shares do not retry on platform runtimes", () => {
  assert.equal(isNonRetryableBaiduNetdiskResourceError(new Error("[BAIDU_NETDISK_IDENTITY_VERIFICATION] errno=132 endpoint=/api/filemanager")), true);
  assert.equal(isNonRetryableBaiduNetdiskResourceError(new Error("[BAIDU_NETDISK_RISK_CONTROL] errno=8001 endpoint=/api/list")), true);
  assert.equal(
    isNonRetryableBaiduNetdiskResourceError(new Error("分享链接不可用：分享文件已过期")),
    true,
  );
  assert.equal(
    isNonRetryableBaiduNetdiskResourceError(new Error("分享链接不可用：分享的文件已经被删除")),
    true,
  );
});

test("a broken Baidu client or unavailable CDP requires repair instead of repeated resource retries", () => {
  for (const message of [
    "[BAIDU_NETDISK_CLIENT_RESTART_REQUIRED] 百度网盘客户端下载组件不可用",
    "端口 9337 不是可用百度网盘 CDP",
    "百度网盘 CDP 核心页面不可用",
  ]) {
    assert.equal(isNonRetryableBaiduNetdiskResourceError(new Error(message)), true);
  }
  assert.equal(isNonRetryableBaiduNetdiskResourceError(new Error("temporary HTTP 503")), false);
});

test("invalid materials require a material change instead of repeating downloads", () => {
  for (const message of [
    "BAIDU_NETDISK_ARCHIVE_REQUIRES_EXTRACTION: 分享内容是压缩包",
    "[remote-episode-content-duplicate] 网盘正片素材重复：第84、85集",
    "[poster-candidates-ambiguous] 根目录图片已下载，但无法确定唯一竖版封面",
  ]) assert.equal(isNonRetryableBaiduNetdiskResourceError(new Error(message)), true);
});

test("optional remotely discovered ownership does not block a poster-only platform", () => {
  assert.deepEqual(
    resolveBaiduNetdiskAssetCompletionRequirements({
      requiredOwnershipImages: 0,
      requiredOwnershipFiles: 0,
      requiredPosterImages: 1,
      discoveredOwnershipImages: 13,
      discoveredOwnershipFiles: 13,
      discoveredPosterImages: 1,
    }),
    {
      ownershipImages: 0,
      ownershipFiles: 0,
      posterImages: 1,
      aiProductionProofFiles: 0,
      metadataFiles: 0,
    },
  );
});

test("explicit ownership requirements remain blocking", () => {
  assert.deepEqual(
    resolveBaiduNetdiskAssetCompletionRequirements({
      requiredOwnershipImages: 13,
      requiredOwnershipFiles: 13,
      discoveredOwnershipImages: 13,
      discoveredOwnershipFiles: 13,
    }),
    {
      ownershipImages: 13,
      ownershipFiles: 13,
      posterImages: 0,
      aiProductionProofFiles: 0,
      metadataFiles: 0,
    },
  );
});

test("strict mode waits for every remotely discovered optional asset", () => {
  assert.deepEqual(
    resolveBaiduNetdiskAssetCompletionRequirements({
      requiredOwnershipImages: 0,
      requiredOwnershipFiles: 0,
      discoveredOwnershipImages: 13,
      discoveredOwnershipFiles: 13,
      discoveredPosterImages: 4,
      discoveredAiProductionProofFiles: 2,
      discoveredMetadataFiles: 7,
      requireAllDiscoveredAssets: true,
    }),
    {
      ownershipImages: 13,
      ownershipFiles: 13,
      posterImages: 4,
      aiProductionProofFiles: 2,
      metadataFiles: 7,
    },
  );
});

test("local ownership directory recognition matches the remote scanner", () => {
  for (const name of ["工程文件", "权属", "主体资质", "版权证明", " 版 权 资料 ", "剪映", "剧创", "AI生成记录", "AI 创作过程"]) {
    assert.equal(isOwnershipDirectoryName(name), true, name);
  }
  assert.equal(isOwnershipDirectoryName("海报封面"), false);
});

test("ownership images under qualification and copyright directories are scanned", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-ownership-scan-"));
  const resourceName = "测试短剧";
  try {
    for (const [index, directory] of ["主体资质", "版权证明"].entries()) {
      const target = path.join(root, resourceName, directory);
      await mkdir(target, { recursive: true });
      await writeFile(path.join(target, `${directory}.jpg`), Buffer.from([index + 1]));
    }

    const materials = await listLocalOwnershipMaterials({ root, resourceName });
    assert.equal(materials.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("unnamed leaf folders with multiple screenshots enter AI proof candidates", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-unnamed-ownership-scan-"));
  const resourceName = "测试短剧";
  const candidate = path.join(root, resourceName, "随意命名资料A");
  const poster = path.join(root, resourceName, "封面");
  try {
    await Promise.all([mkdir(candidate, { recursive: true }), mkdir(poster, { recursive: true })]);
    await Promise.all([
      writeFile(path.join(candidate, "one.png"), Buffer.from([1])),
      writeFile(path.join(candidate, "two.png"), Buffer.from([2])),
      writeFile(path.join(poster, "cover.png"), Buffer.from([3])),
    ]);
    const materials = await listLocalOwnershipMaterials({ root, resourceName });
    assert.deepEqual(materials.map((item) => item.name), ["one.png", "two.png"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("poster and role-image folders do not enter ownership candidates", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-non-ownership-scan-"));
  const resourceName = "测试短剧";
  const ownership = path.join(root, resourceName, "权属文件", "剪映工程图");
  const poster = path.join(root, resourceName, "海报封面", "原始图片");
  const avatars = path.join(root, resourceName, "海报封面", "AI角色头像");
  try {
    await Promise.all([
      mkdir(ownership, { recursive: true }),
      mkdir(poster, { recursive: true }),
      mkdir(avatars, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(ownership, "剪映1.png"), Buffer.from([1])),
      writeFile(path.join(ownership, "剪映2.png"), Buffer.from([2])),
      writeFile(path.join(poster, "封面-1.png"), Buffer.from([3])),
      writeFile(path.join(poster, "封面-2.png"), Buffer.from([4])),
      writeFile(path.join(avatars, "角色-1.png"), Buffer.from([5])),
      writeFile(path.join(avatars, "角色-2.png"), Buffer.from([6])),
    ]);

    const materials = await listLocalOwnershipMaterials({ root, resourceName });
    assert.deepEqual(materials.map((item) => item.name), ["剪映1.png", "剪映2.png"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("resource readiness returns when only unrequested remote ownership is incomplete", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-ready-"));
  const resourceName = "鑫沐痴心";
  try {
    const result = await ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test?pwd=test",
      resourceName,
      localEpisodeVideoRoot: root,
      episodeCount: 0,
      downloadEpisodeVideos: false,
      forceAssetDownload: true,
      requiredPosterImages: 0,
      timeoutMs: 100,
      pollIntervalMs: 1,
      stableCompletePolls: 1,
      downloadShare: async () => ({
        share: { link: "https://pan.baidu.com/s/test", pwd: "test", name: resourceName },
        localPath: path.join(root, "temporary-download", resourceName),
        expectedOwnershipImages: 13,
        expectedOwnershipFiles: 13,
        completed: false,
        skippedExisting: false,
      }),
    });

    assert.equal(result.completed, true);
    assert.equal(result.localPath, path.join(root, resourceName));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("strict asset checking rescans the share even when cached images meet the minimum", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-strict-cached-proofs-"));
  const resourceName = "苟道长生我在魔武大陆加点修仙";
  const proofs = path.join(root, resourceName, "权属文件");
  try {
    await mkdir(proofs, { recursive: true });
    await writeFile(path.join(proofs, "工程文件1.png"), Buffer.from([1]));
    await assert.rejects(ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test", resourceName, localEpisodeVideoRoot: root,
      episodeCount: 0, downloadEpisodeVideos: false, requiredOwnership: { minimumImages: 1 },
      requireAllDiscoveredAssets: true,
      downloadShare: async request => {
        assert.equal(request.requireAllDiscoveredAssets, true);
        throw new Error("REMOTE_RESCAN_REACHED");
      },
    }), /REMOTE_RESCAN_REACHED/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("requests missing Jianying proofs even when unrelated cached ownership images are plentiful", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-jianying-refresh-"));
  const resourceName = "亡妻归来，替身入局";
  const cachedOwnership = path.join(root, resourceName, "权属文件", "剧创工程图");
  let requestedJianyingImages = 0;
  try {
    await mkdir(cachedOwnership, { recursive: true });
    await Promise.all(Array.from({ length: 12 }, (_, index) => (
      writeFile(path.join(cachedOwnership, `剧创${index + 1}.png`), Buffer.from([index + 1]))
    )));

    await assert.rejects(
      ensureBaiduNetdiskEpisodeVideos({
        shareText: "https://pan.baidu.com/s/test?pwd=test",
        resourceName,
        localEpisodeVideoRoot: root,
        episodeCount: 0,
        downloadEpisodeVideos: false,
        requiredOwnership: { minimumImages: 4, minimumJianyingImages: 4 },
        timeoutMs: 10,
        pollIntervalMs: 1,
        stableCompletePolls: 1,
        downloadShare: async (request) => {
          requestedJianyingImages = request.expectedOwnershipCounts?.minimumJianyingImages ?? 0;
          return {
            share: { link: "https://pan.baidu.com/s/test", pwd: "test", name: resourceName },
            localPath: path.join(root, "empty-download", resourceName),
            completed: false,
            skippedExisting: false,
          };
        },
      }),
      /等待百度网盘资源下载完成超时/u,
    );
    assert.equal(requestedJianyingImages, 4);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("video-only readiness ignores remotely discovered metadata files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-video-only-"));
  const resourceName = "最后一道公差";
  try {
    const result = await ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test?pwd=test",
      resourceName,
      localEpisodeVideoRoot: root,
      episodeCount: 0,
      downloadEpisodeVideos: false,
      downloadAssetMaterials: false,
      forceAssetDownload: true,
      requireAllDiscoveredAssets: true,
      timeoutMs: 100,
      pollIntervalMs: 1,
      stableCompletePolls: 1,
      downloadShare: async (request) => {
        assert.equal(request.requireAllDiscoveredAssets, false);
        return {
          share: { link: "https://pan.baidu.com/s/test", pwd: "test", name: resourceName },
          localPath: path.join(root, "temporary-download", resourceName),
          expectedMetadataFiles: 7,
          completed: false,
          skippedExisting: false,
        };
      },
    });

    assert.equal(result.completed, true);
    assert.equal(result.localPath, path.join(root, resourceName));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("keeps the exact episode directory separate from sibling assets and preserves all covers", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-sibling-assets-"));
  const resourceName = "货车被当免费拉货站，我收车";
  const batch = path.join(root, "download-batch");
  const videoDir = path.join(batch, `成片-${resourceName}`);
  const ownershipDir = path.join(batch, "权属工程文件");
  const posterDir = path.join(batch, "海报");
  const unrelatedDir = path.join(batch, "其他下载");
  const targetRoot = path.join(root, "standardized");
  try {
    await Promise.all([
      mkdir(videoDir, { recursive: true }),
      mkdir(ownershipDir, { recursive: true }),
      mkdir(posterDir, { recursive: true }),
      mkdir(unrelatedDir, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(videoDir, `${resourceName}-第1集.mp4`), Buffer.from([1, 2, 3])),
      writeFile(path.join(unrelatedDir, `${resourceName}-第1集.mp4`), Buffer.from([9, 9, 9])),
      writeFile(path.join(ownershipDir, `${resourceName}-工程文件1.png`), Buffer.from([4])),
      writeFile(path.join(posterDir, "封面2比3.jpg"), await posterFixture("red")),
      writeFile(path.join(posterDir, "封面7比10.jpg"), await posterFixture("blue")),
    ]);

    const result = await ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test?pwd=test",
      resourceName,
      localEpisodeVideoRoot: targetRoot,
      episodeCount: 1,
      requiredOwnership: { minimumImages: 1 },
      requiredPosterImages: 1,
      timeoutMs: 1_000,
      pollIntervalMs: 1,
      stableCompletePolls: 1,
      downloadShare: async () => ({
        share: { link: "https://pan.baidu.com/s/test", pwd: "test", name: resourceName },
        downloadRoot: batch,
        localPath: videoDir,
        expectedOwnershipImages: 1,
        expectedOwnershipFiles: 1,
        expectedPosterImages: 2,
        completed: true,
        skippedExisting: false,
      }),
    });

    assert.equal(result.completed, true);
    assert.deepEqual(
      (await readdir(path.join(targetRoot, resourceName, "海报封面")))
        .filter((name) => name.endsWith(".jpg")),
      [`${resourceName} - 海报.jpg`, `${resourceName} - 海报2.jpg`],
    );
    assert.deepEqual(
      (await readdir(path.join(targetRoot, resourceName))).filter((name) => name.endsWith(".mp4")),
      [`${resourceName} - 第1集.mp4`],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("downloads and preserves a nested wrapped synopsis directory for Douyin metadata", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-metadata-"));
  const resourceName = "货车被当免费拉货站，我收车";
  const batch = path.join(root, "download-batch");
  const resourceDir = path.join(batch, resourceName);
  const posterDir = path.join(batch, "海报");
  const wrapperName = `A刘晓-${resourceName}`;
  const metadataDir = path.join(batch, wrapperName, "简介");
  const targetRoot = path.join(root, "standardized");
  let requestedMetadataTextFiles = 0;
  try {
    await Promise.all([
      mkdir(resourceDir, { recursive: true }),
      mkdir(posterDir, { recursive: true }),
      mkdir(metadataDir, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(posterDir, "封面.jpg"), await posterFixture("red")),
      writeFile(path.join(metadataDir, "剧情及角色介绍.txt"), "刘晓是货车司机。", "utf8"),
      writeFile(path.join(metadataDir, "刘晓-角色头像.png"), Buffer.from([4, 5, 6])),
    ]);

    const result = await ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test?pwd=test",
      resourceName,
      localEpisodeVideoRoot: targetRoot,
      episodeCount: 0,
      downloadEpisodeVideos: false,
      requiredPosterImages: 1,
      requiredMetadataTextFiles: 1,
      timeoutMs: 1_000,
      pollIntervalMs: 1,
      stableCompletePolls: 1,
      downloadShare: async (request) => {
        requestedMetadataTextFiles = request.expectedMetadataTextFiles ?? 0;
        return {
          share: { link: "https://pan.baidu.com/s/test", pwd: "test", name: resourceName },
          downloadRoot: batch,
          localPath: resourceDir,
          expectedPosterImages: 1,
          expectedMetadataTextFiles: 1,
          expectedMetadataFiles: 2,
          remoteMetadata: {
            files: [
              { name: "剧情及角色介绍.txt", path: `/分享/${wrapperName}/简介/剧情及角色介绍.txt` },
              { name: "刘晓-角色头像.png", path: `/分享/${wrapperName}/简介/刘晓-角色头像.png` },
            ],
            textFiles: [
              { name: "剧情及角色介绍.txt", path: `/分享/${wrapperName}/简介/剧情及角色介绍.txt` },
            ],
            roots: [{ path: `/分享/${wrapperName}/简介`, fsId: 1 }],
          },
          completed: true,
          skippedExisting: false,
        };
      },
    });

    assert.equal(result.completed, true);
    assert.equal(requestedMetadataTextFiles, 1);
    assert.deepEqual(
      await readdir(path.join(targetRoot, resourceName, "海报封面", "剧情资料")),
      ["剧情及角色介绍.txt"],
    );
    assert.deepEqual(
      await readdir(path.join(targetRoot, resourceName, "海报封面", "原始图片")),
      ["刘晓-角色头像.png", "封面.jpg"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("aborting a download wait stops promptly and cancels the native task", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-abort-"));
  const resourceName = "终止测试短剧";
  const controller = new AbortController();
  const cancelledTasks: string[] = [];
  try {
    const pending = ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test?pwd=test",
      resourceName,
      localEpisodeVideoRoot: root,
      episodeCount: 1,
      timeoutMs: 60_000,
      pollIntervalMs: 10_000,
      signal: controller.signal,
      downloadShare: async () => ({
        share: { link: "https://pan.baidu.com/s/test", pwd: "test", name: resourceName },
        localPath: path.join(root, "temporary-download", resourceName),
        completed: false,
        skippedExisting: false,
      }),
      cancelDownloadTask: async ({ targetName }) => {
        cancelledTasks.push(targetName);
      },
      onProgress: ({ phase }) => {
        if (phase === "download-submitted") {
          queueMicrotask(() => controller.abort(new Error("用户已终止当前任务。")));
        }
      },
    });

    await assert.rejects(pending, /用户已终止当前任务/);
    assert.deepEqual(cancelledTasks, [resourceName]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("fails after a completed native download remains locally incomplete for 15 polls", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-stalled-complete-"));
  const resourceName = "本地缺集测试剧";
  const downloadDir = path.join(root, "download");

  try {
    await mkdir(downloadDir, { recursive: true });
    await writeFile(path.join(downloadDir, `${resourceName}-第1集.mp4`), "episode-1");

    await assert.rejects(
      ensureBaiduNetdiskEpisodeVideos({
        shareText: "https://pan.baidu.com/s/test?pwd=test",
        resourceName,
        localEpisodeVideoRoot: root,
        episodeCount: 2,
        requiredPosterImages: 0,
        timeoutMs: 2_000,
        pollIntervalMs: 1,
        stableCompletePolls: 1,
        downloadShare: async () => ({
          share: { link: "https://pan.baidu.com/s/test", pwd: "test", name: resourceName },
          localPath: downloadDir,
          completed: false,
          skippedExisting: false,
        }),
        getDownloadTaskStatus: async () => ({
          found: true,
          name: resourceName,
          localPath: downloadDir,
          status: "下载完成",
          completed: true,
          tasks: [resourceName],
        }),
      }),
      /连续15次检查无变化：期望2集，实际识别1集，缺少第2集/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("history without a live transfer defers recovery while partial files grow, then stops after three unchanged checks", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "baidu-history-"));
  t.after(() => rm(root, {recursive:true,force:true}));
  const downloadRoot = path.join(root, "native");
  await mkdir(downloadRoot);
  const messages: string[] = [];
  let polls = 0;
  await assert.rejects(ensureBaiduNetdiskEpisodeVideos({
    shareText: "https://pan.baidu.com/s/test", resourceName:"历史记录", episodeCount:2,
    localEpisodeVideoRoot:path.join(root,"local"), downloadAssetMaterials:false,
    timeoutMs:3000, pollIntervalMs:1, stableCompletePolls:1,
    downloadShare:async()=>({
      share:{link:"https://pan.baidu.com/s/test",pwd:"",name:"历史记录"},
      downloadRoot, localPath:downloadRoot, completed:false, skippedExisting:false,
    }),
    getDownloadTaskStatus:async()=>{
      polls++;
      if (polls <= 4) await writeFile(path.join(downloadRoot,"第1集.mp4.baiduyun.downloading"), "x".repeat(polls));
      return {found:false, completed:false, status:"客户端历史记录（本地待核验）", localPath:downloadRoot, tasks:[]};
    },
    onProgress:progress=>{ if (progress.nativeStatus) messages.push(progress.nativeStatus); },
  }), /\[download-task-missing\]/);
  assert.equal(polls,6);
  assert.ok(messages.some(message=>message.includes("历史记录") && message.includes("2/3")));
});

test("a stalled live row releases the monitor without cancelling native work, even if progress used to be local only", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "baidu-stalled-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "native");
  await mkdir(folder);
  let now = Date.now(), polls = 0, cancellations = 0;
  t.mock.method(Date, "now", () => now);
  await assert.rejects(ensureBaiduNetdiskEpisodeVideos({
    shareText: "https://pan.baidu.com/s/test", resourceName: "停滞测试", episodeCount: 2,
    localEpisodeVideoRoot: path.join(root, "local"), downloadAssetMaterials: false,
    timeoutMs: 3_600_000, noProgressTimeoutMs: 300_000, pollIntervalMs: 1,
    downloadShare: async () => ({
      share: { link: "https://pan.baidu.com/s/test", pwd: "", name: "停滞测试" },
      downloadRoot: folder, localPath: folder, completed: false, skippedExisting: false,
    }),
    cancelDownloadTask: async () => { cancellations++; },
    getDownloadTaskStatus: async () => {
      now += 100_000;
      if (++polls <= 5) await writeFile(path.join(folder, "1.mp4.bdtmp"), "x".repeat(polls));
      return { found: true, completed: false, finishSize: 0, localPath: folder, tasks: [] };
    },
  }), /NETDISK_NO_PROGRESS/);
  assert.equal(polls, 8);
  assert.equal(cancellations, 0);
});

test("fails quickly when a submitted native download task disappears", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-missing-native-task-"));
  const resourceName = "传输列表消失测试剧";
  let statusChecks = 0;

  try {
    await assert.rejects(
      ensureBaiduNetdiskEpisodeVideos({
        shareText: "https://pan.baidu.com/s/test?pwd=test",
        resourceName,
        localEpisodeVideoRoot: root,
        episodeCount: 2,
        requiredPosterImages: 0,
        timeoutMs: 2_000,
        pollIntervalMs: 1,
        stableCompletePolls: 1,
        downloadShare: async () => ({
          share: { link: "https://pan.baidu.com/s/test", pwd: "test", name: resourceName },
          localPath: path.join(root, "download"),
          completed: false,
          skippedExisting: false,
        }),
        getDownloadTaskStatus: async () => {
          statusChecks += 1;
          return {
            found: false,
            name: resourceName,
            completed: false,
            tasks: [],
          };
        },
      }),
      /\[download-task-missing\].*连续3次检查均不存在.*本地识别0\/2集/,
    );
    assert.equal(statusChecks, 3);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function fastStatusRetries(t: TestContext) {
  const delays: number[] = [];
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (callback: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 10_000) delays.push(ms);
    return original(callback, ms === 10_000 ? 1 : ms, ...args);
  });
  return delays;
}

test("an unreadable status gets five read-only retries at ten seconds and is never treated as missing", async t => {
  const delays = fastStatusRetries(t);
  const root = await mkdtemp(path.join(tmpdir(), "baidu-status-unavailable-"));
  try {
    for (const empty of [false, true]) {
      let submissions = 0, reads = 0;
      await assert.rejects(ensureBaiduNetdiskEpisodeVideos({
        shareText: "https://pan.baidu.com/s/test", resourceName: "读取失败测试剧",
        localEpisodeVideoRoot: root, episodeCount: 2, requiredPosterImages: 0,
        timeoutMs: 60_000, pollIntervalMs: 1, stableCompletePolls: 1,
        downloadShare: async () => {
          submissions++;
          return { share: { link: "https://pan.baidu.com/s/test", pwd: "", name: "读取失败测试剧" },
            localPath: path.join(root, "download"), completed: false, skippedExisting: false };
        },
        getDownloadTaskStatus: async () => {
          reads++;
          if (empty) return undefined;
          throw new Error("客户端快照读取失败");
        },
      }), /\[download-task-status-unavailable\].*重试查询下载状态 5 次.*已保留原下载/);
      assert.equal(reads, 6);
      assert.deepEqual(delays.splice(0), Array(5).fill(10_000));
      assert.equal(submissions, 1);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});


test("a client that keeps writing while unreachable can finish locally or resume the original status read", async t => {
  const delays = fastStatusRetries(t);
  for (const localOnly of [true, false]) {
    const root = await mkdtemp(path.join(tmpdir(), "baidu-recover-read-"));
    const folder = path.join(root, "download");
    const partial = path.join(folder, "第1集.mp4.baiduyun.downloading");
    const messages: string[] = [];
    let submissions = 0, reads = 0, cancellations = 0;
    try {
      await mkdir(folder);
      const result = await ensureBaiduNetdiskEpisodeVideos({
        shareText:"https://pan.baidu.com/s/test", resourceName:"下载恢复", localEpisodeVideoRoot:root,
        episodeCount:1, requiredPosterImages:0, timeoutMs:60_000, pollIntervalMs:1, stableCompletePolls:1,
        downloadShare: async () => {
          submissions++;
          return { share:{link:"https://pan.baidu.com/s/test",pwd:"",name:"下载恢复"},
            localPath:folder, downloadRoot:folder, completed:false, skippedExisting:false };
        },
        onLog: message => { messages.push(message); },
        cancelDownloadTask: async () => { cancellations++; },
        getDownloadTaskStatus: async () => {
          reads++;
          if (localOnly && reads <= 7) await writeFile(partial, "x".repeat(reads));
          if (reads === (localOnly ? 7 : 6)) {
            await writeFile(path.join(folder, "第1集.mp4"), "video");
            if (!localOnly) return {found:true, completed:true, tasks:[], localPath:folder};
          }
          throw new Error("CdpConnectionError: Runtime.enable 超时（15 秒），网盘客户端未及时响应");
        },
      });
      assert.equal(result.completed, true);
      assert.equal(reads, localOnly ? 7 : 6);
      assert.deepEqual(delays.splice(0), Array(localOnly ? 7 : 5).fill(10_000));
      assert.equal(submissions, 1);
      assert.equal(cancellations, 0);
      assert.ok(messages.some(message => message.includes(localOnly ? "本地下载文件仍在变化" : "进度读取已恢复")));
    } finally { await rm(root, {recursive:true,force:true}); }
  }
});

test("limited downloads track individual episodes instead of failing on a missing parent task", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-individual-"));
  const resourceName = "逐集测试剧";
  const downloaded = path.join(root, "download", resourceName);
  let checks = 0;
  try {
    await mkdir(downloaded, { recursive: true });
    for (let index = 1; index <= 29; index++) await writeFile(path.join(downloaded, `第${index}集.mp4`), "video");
    const result = await ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test", resourceName, localEpisodeVideoRoot: root,
      episodeCount: 31, episodeDownloadLimit: 31, timeoutMs: 5000, pollIntervalMs: 1, stableCompletePolls: 1,
      downloadShare: async () => ({
        share: { link: "https://pan.baidu.com/s/test", pwd: "", name: resourceName },
        downloadRoot: path.dirname(downloaded), localPath: downloaded, completed: false, skippedExisting: false,
        remoteVideos: { files: Array.from({ length: 31 }, (_, index) => ({ index: index + 1, name: `第${index + 1}集.mp4`, path: `/本剧/第${index + 1}集.mp4` })) },
      }),
      getDownloadTaskStatus: async request => {
        assert.equal(request.targetNames?.length, 31);
        assert.equal(request.expectedDownloadRoot, path.dirname(downloaded));
        checks++;
        if (checks === 4) for (const index of [30, 31]) await writeFile(path.join(downloaded, `第${index}集.mp4`), "video");
        return { found: true, localPath: downloaded, completed: false, tasks: ["第30集.mp4", "第31集.mp4"] };
      },
    });
    assert.ok(result.completed);
    assert.equal(checks, 4);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a 50-episode source completes a 30-episode download and reuses those files", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-limit-"));
  const resourceName = "五十集二创测试剧";
  const downloaded = path.join(root, "download", resourceName);
  try {
    const options = {
      shareText: "https://pan.baidu.com/s/test", resourceName, localEpisodeVideoRoot: root,
      episodeCount: 50, episodeDownloadLimit: 30, timeoutMs: 2000, pollIntervalMs: 1, stableCompletePolls: 1,
    };
    const result = await ensureBaiduNetdiskEpisodeVideos({
      ...options,
      downloadShare: async request => {
        // Remote validation must still check the full original source.
        assert.equal(request.expectedEpisodeCount, 50);
        assert.equal(request.episodeDownloadLimit, 30);
        await mkdir(downloaded, { recursive: true });
        for (let index = 1; index <= 30; index++) {
          await writeFile(path.join(downloaded, `第${index}集.mp4`), "video");
        }
        return {
          share: { link: "https://pan.baidu.com/s/test", pwd: "", name: resourceName },
          localPath: downloaded, completed: false, skippedExisting: false,
        };
      },
    });
    assert.equal(result.completed, true);
    assert.equal(result.episodeCount, 30);
    const reused = await ensureBaiduNetdiskEpisodeVideos({
      ...options,
      downloadShare: async () => { throw new Error("must reuse the existing 30 episodes"); },
    });
    assert.equal(reused.skippedExisting, true);
    assert.equal(reused.episodeCount, 30);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("limited downloads ignore later local episodes while waiting for other materials", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-limit-extra-"));
  const resourceName = "二创额外集测试剧";
  const downloaded = path.join(root, "download", resourceName);
  const stableIndexes: number[] = [];
  try {
    const result = await ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test", resourceName, localEpisodeVideoRoot: root,
      episodeCount: 50, episodeDownloadLimit: 30, requiredMetadataTextFiles: 1,
      timeoutMs: 2000, pollIntervalMs: 1, stableCompletePolls: 1,
      onStableEpisodeFiles: files => { stableIndexes.push(...files.map(file => file.index)); },
      downloadShare: async () => {
        await mkdir(downloaded, { recursive: true });
        for (let index = 1; index <= 50; index++) {
          await writeFile(path.join(downloaded, `第${index}集.mp4`), "video");
        }
        return {
          share: { link: "https://pan.baidu.com/s/test", pwd: "", name: resourceName },
          localPath: downloaded, completed: false, skippedExisting: false,
        };
      },
      getDownloadTaskStatus: async () => {
        const metadata = path.join(root, resourceName, "海报封面", "剧情资料");
        await mkdir(metadata, { recursive: true });
        await writeFile(path.join(metadata, "简介.txt"), "description");
        return { found: true, localPath: downloaded, completed: true, tasks: [] };
      },
    });
    assert.equal(result.completed, true);
    assert.equal(result.episodeCount, 30);
    assert.deepEqual(stableIndexes.sort((a, b) => a - b), Array.from({ length: 30 }, (_, index) => index + 1));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("limited downloads still reject missing episodes in the requested range", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "drama-baidu-limit-missing-"));
  const resourceName = "二创缺集测试剧";
  const downloaded = path.join(root, "download", resourceName);
  try {
    await mkdir(downloaded, { recursive: true });
    for (let index = 1; index <= 29; index++) await writeFile(path.join(downloaded, `第${index}集.mp4`), "video");
    await assert.rejects(ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test", resourceName, localEpisodeVideoRoot: root,
      episodeCount: 50, episodeDownloadLimit: 30, timeoutMs: 2000, pollIntervalMs: 1, stableCompletePolls: 1,
      downloadShare: async () => ({
        share: { link: "https://pan.baidu.com/s/test", pwd: "", name: resourceName },
        localPath: downloaded, completed: false, skippedExisting: false,
      }),
      getDownloadTaskStatus: async () => ({ found: true, completed: true, localPath: downloaded, tasks: [] }),
    }), /期望30集，实际识别29集，缺少第30集/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a sparse repair reuses only episode 19 of a 51-episode drama without downloading", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "baidu-sparse-reuse-"));
  try {
    await mkdir(path.join(root, "补传剧"));
    await writeFile(path.join(root, "补传剧", "第19集.mp4"), "episode19");
    const result = await ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test", resourceName: "补传剧", localEpisodeVideoRoot: root,
      episodeCount: 51, episodeDownloadNumbers: [19], downloadAssetMaterials: false,
      downloadShare: async () => { throw new Error("must reuse the existing episode"); },
    });
    assert.equal(result.skippedExisting, true);
    assert.equal(result.episodeCount, 1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a sparse download waits for episode 19 only, preserves its index and ignores other source episodes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "baidu-sparse-download-"));
  const downloaded = path.join(root, "download");
  try {
    await mkdir(downloaded);
    await writeFile(path.join(downloaded, "第1集.mp4"), "episode1");
    await writeFile(path.join(downloaded, "第19集.mp4"), "episode19");
    const result = await ensureBaiduNetdiskEpisodeVideos({
      shareText: "https://pan.baidu.com/s/test", resourceName: "补传剧", localEpisodeVideoRoot: path.join(root, "output"),
      episodeCount: 51, episodeDownloadNumbers: [19], downloadAssetMaterials: false,
      timeoutMs: 2000, pollIntervalMs: 1, stableCompletePolls: 1,
      downloadShare: async request => {
        assert.deepEqual(request.episodeDownloadNumbers, [19]);
        assert.equal(request.expectedEpisodeCount, 51);
        return { share: { link: "https://pan.baidu.com/s/test", pwd: "", name: "补传剧" },
          localPath: downloaded, completed: true, skippedExisting: false };
      },
    });
    assert.equal(result.episodeCount, 1);
    assert.equal(result.completed, true);
    const files = await readdir(result.localPath);
    assert.ok(files.some(file => file.includes("第19集")));
    assert.ok(!files.some(file => file.includes("第1集")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

for (const numbers of [[], [0], [52], [19, 19]]) {
  test(`rejects unsafe sparse requests before a download: ${JSON.stringify(numbers)}`, async () => {
    await assert.rejects(ensureBaiduNetdiskEpisodeVideos({ shareText: "https://pan.baidu.com/s/test", resourceName: "补传剧",
      localEpisodeVideoRoot: "unused", episodeCount: 51, episodeDownloadNumbers: numbers,
      downloadShare: async () => { throw new Error("must not submit a download"); },
    }), /按集补传的集号无效/);
  });
}

test("keeps distinct same-name engineering images and waits for their complete downloads", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "engineering-download-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resourceName = "工程图下载";
  const resource = path.join(root, resourceName);
  await mkdir(resource);
  const downloads: Array<{ file: string; relative: string; size: number }> = [];
  for (const folder of ["A", "B"]) {
    const dir = path.join(root, folder);
    await mkdir(dir);
    const file = path.join(dir, "1.png");
    await writeFile(file, folder === "A" ? "aa" : "b");
    downloads.push({ file, relative: folder + "/1.png", size: 2 });
  }
  const run = (timeoutMs: number) => ensureBaiduNetdiskEpisodeVideos({
    shareText: "https://pan.baidu.com/s/test", resourceName, localEpisodeVideoRoot: root,
    episodeCount: 0, downloadEpisodeVideos: false, discoverProofs: "production",
    requiredOwnership: { minimumImages: 0 }, requiredPosterImages: 0,
    stableCompletePolls: 1, pollIntervalMs: 1, timeoutMs,
    downloadShare: async () => ({
      share: { link: "https://pan.baidu.com/s/test", pwd: "", name: resourceName },
      localPath: resource, downloadRoot: root, productionImageDownloads: downloads,
      completed: true, skippedExisting: false,
    }),
  });
  await assert.rejects(run(200), /B\/1.png/);
  await writeFile(downloads[1]!.file, "bb");
  assert.equal((await run(3000)).completed, true);
  const target = path.join(resource, "工程图片候选");
  const contents = await Promise.all((await readdir(target)).map(dir => readFile(path.join(target, dir, "1.png"), "utf8")));
  assert.deepEqual(contents.sort(), ["aa", "bb"]);
});
