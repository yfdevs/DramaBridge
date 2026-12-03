import { isMaterialImageName } from "@dramabridge/file-utils";
import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { join } from "node:path";

import {
  areBaiduNetdiskFilesStrictlyIdentical,
  sanitizeBaiduPageFileName,
  baiduShareFailureText,
  classifyBaiduNetdiskOwnershipProofName,
  assertDistinctBaiduEpisodeContent,
  findDuplicateBaiduEpisodeContent,
  collapseIdenticalRemoteEpisodeAliases,
  compareRemoteVideoDirectoryCandidates,
  chooseCompleteEpisodeDirectories,
  baiduVideoSubtitleDirectoryPreference,
  inspectContiguousEpisodeIndexes,
  isBaiduAssetRootCovered,
  isAutomationTemporaryTransferPath,
  isBaiduNetdiskIncompleteProgressDirectoryName,
  isBaiduNetdiskOwnershipProofDirectoryName,
  isBaiduNamedScreenshotCandidate,
  isBaiduNetdiskScreenshotCandidateDirectory,
  isGenericBaiduNetdiskMaterialDirectoryName,
  isSupportedEpisodeVideoFileName,
  matchBaiduLeadingEpisodeIndex,
  planBaiduNetdiskSyncItem,
  resolveBaiduAssetDownloadRoot,
  resolveBaiduMetadataDownloadRoot,
  isSameBaiduCdpTarget,
  selectTrackedBaiduShareTarget,
  selectLeadingEpisodeFiles,
  shouldDownloadMixedPosterAsFile,
  shouldDownloadBaiduOwnershipDirectories,
  selectBaiduPosterCandidates,
  validateRemoteEpisodePathSelection,
  type RemoteVideoDirectoryCandidateScore,
} from "../../src/workflows/download-baidu-folder.js";
import { normalizeBaiduMd5 } from "../../src/domain/file-checksum.js";
import type { CdpTarget } from "../../src/domain/types.js";

test("single-file metadata downloads preserve character folders and never download the video parent", () => {
  assert.equal(resolveBaiduMetadataDownloadRoot("D:/materials/剧", "/剧", "/剧/简介.txt"), "D:\\materials\\剧");
  assert.equal(resolveBaiduMetadataDownloadRoot("D:/materials/剧", "/剧", "/剧/人物/甲/简介.txt"), "D:\\materials\\剧\\人物\\甲");
  assert.notEqual(resolveBaiduMetadataDownloadRoot("D:/materials/剧", "/剧", "/剧/人物/甲/简介.txt"), resolveBaiduMetadataDownloadRoot("D:/materials/剧", "/剧", "/剧/人物/乙/简介.txt"));
  assert.throws(() => resolveBaiduMetadataDownloadRoot("D:/materials/剧", "/剧", "/其他剧/简介.txt"), /不在剧目目录内/);
});

const cdpTarget = (id: string, url: string): CdpTarget => ({
  id,
  type: "webview",
  title: "百度网盘",
  url,
  webSocketDebuggerUrl: `ws://127.0.0.1:9337/devtools/page/${id}`,
});

test("serialized root screenshot discovery keeps WeChat captures without classifying posters or videos as proofs", () => {
  const matches = runInNewContext(`(${isBaiduNamedScreenshotCandidate.toString()})`) as typeof isBaiduNamedScreenshotCandidate;
  for (const name of ["微信图片_20261126171041_101_31.png", "截图 01.JPG", "Screenshot-02.jpeg"]) assert.equal(matches(name), true);
  for (const name of ["16：9.png", "角色.png", "截图.mp4", "截图.pdf"]) assert.equal(matches(name), false);
});

test("collects Tencent production candidates from mixed share roots for subsequent visual verification", () => {
  const candidate = runInNewContext(`(${isMaterialImageName.toString()})`) as typeof isMaterialImageName;
  for (const name of ["1.png", "4.png", "陈丽.png", "16x9封面.png", "任意图.webp", "提示词1.png", "提示词4.png", "2fac561188cd11b1791aab2169be7fa9.png"]) {
    assert.equal(candidate(name), true);
    assert.equal(isBaiduNamedScreenshotCandidate(name), false);
  }
  for (const name of ["截图.mp4", "1.pdf"]) assert.equal(candidate(name), false);
});

test("serialized poster detection accepts the unique root cover in 一元餐盒的代价 without treating proofs or ambiguous images as covers", () => {
  const select = runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
  const hashed = "b45d282d3a0b4caa2413ff0af78b97d8.png";
  const root = { imageNames: [hashed], directoryName: "一元餐盒的代价", isResourceRoot: true, excludedScope: false };
  assert.equal(select(root).kind, "root");
  assert.deepEqual([...select(root).names], [hashed]);
  assert.equal(select({ ...root, isResourceRoot: false }).names.length, 0);
  assert.equal(select({ ...root, excludedScope: true, directoryName: "权属", imageNames: ["海报工程截图.png"] }).names.length, 0);
  assert.deepEqual([...select({ ...root, imageNames: [hashed, "头像.png"] }).names], [hashed, "头像.png"], "root images are candidates, not a final cover choice");
  assert.equal(select({ ...root, imageNames: [hashed, "cover_9x16.png"] }).kind, "named");
  assert.deepEqual([...select({ ...root, imageNames: [hashed, "cover_9x16.png"] }).names], ["cover_9x16.png"]);
  assert.equal(select({ ...root, directoryName: "poster", isResourceRoot: false }).kind, "directory");
});

test("root screenshot and poster mixtures retain every candidate for local validation", () => {
  const select = runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
  const names = ['3e1702c00857a6f7302180270d997fce.png', '6eb5e61c6393f75922480b7dc2b35b30.png',
    '7d62a6ad7dab3427f642c77bf13b9ad6.png', '626fa0a02c9b5a1b2abbb89343ce37ab.png', 'entity_16.png'];
  const options = { imageNames: names, directoryName: '大旱将至：我把祖宅三百块卖了', isResourceRoot: true, excludedScope: false };
  assert.equal(select(options).kind, 'root');
  assert.deepEqual([...select(options).names], names);
  assert.equal(select({ ...options, isResourceRoot: false }).names.length, 0);
  assert.equal(select({ ...options, excludedScope: true }).names.length, 0);
});

test("serialized Baidu page name sanitization preserves full-width drama punctuation", () => {
  const sanitize = runInNewContext(`(${sanitizeBaiduPageFileName.toString()})`) as typeof sanitizeBaiduPageFileName;
  const title = "我卖老宅供她开店，她让我睡美容床";
  assert.equal(sanitize(title, { replacement: "_" }), title);
  assert.equal(sanitize("剧名:第一季?", { replacement: "_" }), "剧名_第一季_");
});

test("serialized poster detection follows explicit cover ancestors without accepting character avatars or proof scopes", () => {
  const select = runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
  const base = { imageNames: ["a9f3.png", "b7c1.png"], directoryName: "原始图片", relativeDirectoryPath: "/海报/原始图片", isResourceRoot: false, excludedScope: false };
  assert.equal(select(base).kind, "directory");
  assert.deepEqual([...select(base).names], base.imageNames);
  assert.equal(select({ ...base, relativeDirectoryPath: "/海报/角色头像" }).kind, "none");
  assert.equal(select({ ...base, relativeDirectoryPath: "/海报/原始图片", excludedScope: true }).kind, "none");
  assert.equal(select({ ...base, relativeDirectoryPath: "/其他图片/原始图片" }).kind, "none");
});

test("explicit cover filenames remain recognizable in structurally inferred screenshot folders", () => {
  const entries = [{ name: "封面.jpg", isDirectory: false }, { name: "截图.png", isDirectory: false }];
  assert.equal(isBaiduNetdiskScreenshotCandidateDirectory(entries, 1, "/素材"), true);
  const select = runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
  const candidate = select({ imageNames: entries.map(entry => entry.name), directoryName: "素材", isResourceRoot: false, excludedScope: false });
  assert.equal(candidate.kind, "named");
  assert.deepEqual([...candidate.names], ["封面.jpg"]);
  assert.equal(select({ imageNames: entries.map(entry => entry.name), directoryName: "权属", isResourceRoot: false, excludedScope: true }).kind, "none");
});

test("mixed ownership folder nominates only a unique generated-image cover candidate", () => {
  const select = runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
  const generated = "ChatGPT Image 2026年9月17日 15_47_39.png";
  const screenshots = ["1.png", "2.png", "3.png", "4.png", "ScreenShot_20260917.png", "微信图片_20260917.png"];
  const base = { imageNames: [...screenshots, generated], directoryName: "权属", isResourceRoot: false, excludedScope: true, allowGeneratedInExcludedScope: true };
  assert.equal(select(base).kind, "generated");
  assert.deepEqual([...select(base).names], [generated]);
  assert.equal(select({ ...base, imageNames: screenshots }).kind, "none");
  assert.equal(select({ ...base, imageNames: ["ScreenShot_20260917.png"] }).kind, "none");
  assert.equal(select({ ...base, imageNames: [...base.imageNames, "ChatGPT Image 2026年9月18日 10_00_00.png"] }).kind, "none");
  assert.equal(select({ ...base, allowGeneratedInExcludedScope: false }).kind, "none");
});

test("finished cherry posters inside 工程 override proof scope without accepting screenshots or AI proof files", () => {
  const select = runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
  const options = { imageNames: ["1.jpg", "14.jpg", "封面1.png", "封面2.png", "海报工程截图.png", "封面生成记录.png"],
    directoryName: "工程", relativeDirectoryPath: "/两筐樱桃，赔掉一座市场/工程", isResourceRoot: false,
    excludedScope: true, allowNamedInExcludedScope: true, allowGeneratedInExcludedScope: true };
  assert.equal(isBaiduNetdiskOwnershipProofDirectoryName(options.directoryName), true);
  assert.equal(select(options).kind, "named");
  assert.deepEqual([...select(options).names], ["封面1.png", "封面2.png"]);
  assert.equal(select({ ...options, imageNames: ["1.jpg", "海报工程截图.png"] }).kind, "none");
  assert.equal(select({ ...options, directoryName: "AI制作证明", allowNamedInExcludedScope: false,
    allowGeneratedInExcludedScope: false }).kind, "none");
  assert.equal(select({ ...options, imageNames: ["何桂英.png", "陆铮.png"] }).kind, "none");
});

test("abbreviated 漫剧封 filenames win over character portraits and screenshot names never become fallback covers", () => {
  const select = runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
  const options = { imageNames: ["陈大山.jpg", "陈默.jpg", "抵押宾利换牦牛漫剧封-图片-16-9横向高原雪山场景延展.png"],
    directoryName: "抵押宾利换牦牛", isResourceRoot: true, excludedScope: false };
  assert.equal(select(options).kind, "named");
  assert.deepEqual([...select(options).names], [options.imageNames[2]]);
  for (const directoryName of ["海报", "普通素材"]) {
    assert.equal(select({ ...options, directoryName, imageNames: ["封面截图.png", "poster-proof.png"] }).names.length, 0);
  }
});

test("keeps tracking the same Baidu target after extraction removes the share id", () => {
  const before = cdpTarget("share-1", "https://pan.baidu.com/s/1abc");
  const after = cdpTarget("share-1", "https://pan.baidu.com/disk/main#/index?category=all");

  assert.equal(isSameBaiduCdpTarget(before, after), true);
  assert.equal(selectTrackedBaiduShareTarget([after], [before]), after);
});

test("adopts a unique replacement Baidu target but rejects an ambiguous replacement", () => {
  const before = cdpTarget("share-1", "https://pan.baidu.com/s/1abc");
  const replacement = cdpTarget("share-2", "https://pan.baidu.com/disk/main#/index?category=all");
  const another = cdpTarget("share-3", "https://pan.baidu.com/disk/main#/index?category=video");

  assert.equal(selectTrackedBaiduShareTarget([replacement], [before]), replacement);
  assert.equal(selectTrackedBaiduShareTarget([replacement, another], [before]), undefined);
});

test("limits episode downloads without changing the default full selection", () => {
  const files = Array.from({ length: 8 }, (_, index) => ({
    index: index + 1,
    name: `第${index + 1}集.mp4`,
  }));
  assert.equal(selectLeadingEpisodeFiles(files), files);
  assert.deepEqual(
    selectLeadingEpisodeFiles(files, 4).map((file) => file.index),
    [1, 2, 3, 4],
  );
  assert.throws(() => selectLeadingEpisodeFiles(files, 0), /正整数/);
});

test("isolates generic asset directories under each drama download root", () => {
  const first = resolveBaiduAssetDownloadRoot("D:\\短剧素材", "剧目甲");
  const second = resolveBaiduAssetDownloadRoot("D:\\短剧素材", "剧目乙");
  assert.equal(first, "D:\\短剧素材\\剧目甲");
  assert.equal(second, "D:\\短剧素材\\剧目乙");
  assert.notEqual(first, second);
  assert.equal(resolveBaiduAssetDownloadRoot("/Users/test/Downloads", "剧目甲"), join("/Users/test/Downloads", "剧目甲"));
});

test("downloads a poster as an individual file when it shares the video root in asset-only mode", () => {
  assert.equal(shouldDownloadMixedPosterAsFile({
    videoRootFullyDownloaded: false,
    posterRoot: "/剧目甲/正片",
    videoRoot: "/剧目甲/正片/",
    remoteVideoCount: 24,
  }), true);
  assert.equal(shouldDownloadMixedPosterAsFile({
    videoRootFullyDownloaded: true,
    posterRoot: "/剧目甲/正片",
    videoRoot: "/剧目甲/正片",
    remoteVideoCount: 24,
  }), false);
  assert.equal(shouldDownloadMixedPosterAsFile({
    videoRootFullyDownloaded: false,
    posterRoot: "/剧目甲/海报",
    videoRoot: "/剧目甲/正片",
    remoteVideoCount: 24,
  }), false);
});

test("treats nested asset roots as covered without matching sibling names", () => {
  const submitted = new Set(["/剧目甲/权属文件"]);
  assert.equal(isBaiduAssetRootCovered(submitted, "/剧目甲/权属文件"), true);
  assert.equal(isBaiduAssetRootCovered(submitted, "/剧目甲/权属文件/截图"), true);
  assert.equal(isBaiduAssetRootCovered(submitted, "/剧目甲/权属文件2"), false);
  assert.equal(isBaiduAssetRootCovered(submitted, "/剧目乙/权属文件"), false);
});

test("downloads ownership directories only when the platform requires them", () => {
  assert.equal(shouldDownloadBaiduOwnershipDirectories({
    downloadAssetMaterials: true,
    requiredOwnershipImages: 0,
    requiredOwnershipFiles: 0,
    requireAllDiscoveredAssets: false,
  }), false);
  assert.equal(shouldDownloadBaiduOwnershipDirectories({
    downloadAssetMaterials: true,
    requiredOwnershipImages: 8,
    requiredOwnershipFiles: 0,
    requireAllDiscoveredAssets: false,
  }), true);
  assert.equal(shouldDownloadBaiduOwnershipDirectories({
    downloadAssetMaterials: true,
    requiredOwnershipImages: 0,
    requiredOwnershipFiles: 1,
    requireAllDiscoveredAssets: false,
  }), true);
  assert.equal(shouldDownloadBaiduOwnershipDirectories({
    downloadAssetMaterials: true,
    requiredOwnershipImages: 0,
    requiredOwnershipFiles: 0,
    requireAllDiscoveredAssets: true,
  }), true);
  assert.equal(shouldDownloadBaiduOwnershipDirectories({
    downloadAssetMaterials: false,
    requiredOwnershipImages: 8,
    requiredOwnershipFiles: 8,
    requireAllDiscoveredAssets: true,
  }), false);
});

test("falls back to recursive sync when a missing directory was already saved elsewhere", () => {
  assert.equal(
    planBaiduNetdiskSyncItem({ isdir: 1 }),
    "transfer-directory-with-recursive-fallback",
  );
  assert.equal(
    planBaiduNetdiskSyncItem({ isdir: 1 }, { isdir: 1 }),
    "recurse-existing-directory",
  );
  assert.equal(planBaiduNetdiskSyncItem({ isdir: 0 }), "transfer-file");
  assert.equal(planBaiduNetdiskSyncItem({ isdir: 1 }, { isdir: 0 }), "conflict");
});

test("only reuses files from another Netdisk directory with strong identity evidence", () => {
  assert.equal(
    areBaiduNetdiskFilesStrictlyIdentical(
      { isdir: 0, fs_id: 123, size: 10 },
      { isdir: 0, fs_id: 123, size: 10 },
    ),
    true,
  );
  assert.equal(
    areBaiduNetdiskFilesStrictlyIdentical(
      { isdir: 0, md5: "ABC", size: 10 },
      { isdir: 0, server_md5: "abc", size: 10 },
    ),
    true,
  );
  assert.equal(
    areBaiduNetdiskFilesStrictlyIdentical(
      { isdir: 0, size: 10 },
      { isdir: 0, size: 10 },
    ),
    false,
  );
  assert.equal(
    areBaiduNetdiskFilesStrictlyIdentical(
      { isdir: 1, fs_id: 123 },
      { isdir: 1, fs_id: 123 },
    ),
    false,
  );
});

test("recognizes deleted and expired Baidu share pages before waiting for a file list", () => {
  assert.equal(
    baiduShareFailureText("啊哦，你来晚了，分享的文件已经被删除了，下次要早点哟。"),
    "分享的文件已经被删除",
  );
  assert.equal(
    baiduShareFailureText("啊哦，来晚了，该分享文件已过期"),
    "分享文件已过期",
  );
  assert.equal(baiduShareFailureText("全部文件 正在加载"), "");
  assert.equal(baiduShareFailureText("全部文件\n分享文件已过期.mp4\n100 MB"), "");
});

test("recognizes labeled ownership screenshots from Baidu filenames", () => {
  assert.equal(classifyBaiduNetdiskOwnershipProofName("权属/剪映.png"), "jianying");
  assert.equal(classifyBaiduNetdiskOwnershipProofName("权属/剪映 1.PNG"), "jianying");
  assert.equal(classifyBaiduNetdiskOwnershipProofName("权属/剧创2.png"), "juchuang");
  assert.equal(classifyBaiduNetdiskOwnershipProofName("权属/剪映和剧创/工程1.png"), undefined);
  assert.equal(classifyBaiduNetdiskOwnershipProofName("权属/权属工程文件1.png"), undefined);
});

test("discovers proof screenshots in separately named creation-record directories", () => {
  for (const name of ["工程文件", "剪映", "剧创", "AI生成记录", "AI 创作过程"]) {
    assert.equal(isBaiduNetdiskOwnershipProofDirectoryName(name), true, name);
  }
  assert.equal(isBaiduNetdiskOwnershipProofDirectoryName("封面"), false);
});

test("discovers screenshot directories by structure even when names are arbitrary", () => {
  const images = [
    { name: "a.png", isDirectory: false },
    { name: "b.JPG", isDirectory: false },
  ];
  assert.equal(isBaiduNetdiskScreenshotCandidateDirectory(images, 1), true);
  assert.equal(isBaiduNetdiskScreenshotCandidateDirectory(images, 2, "/海报封面/原始图片"), false);
  assert.equal(isBaiduNetdiskScreenshotCandidateDirectory(images, 2, "/海报封面/AI角色头像"), false);
  assert.equal(isBaiduNetdiskScreenshotCandidateDirectory(images, 1, "/剪映工程图"), true);
  assert.equal(isBaiduNetdiskScreenshotCandidateDirectory(images, 0), false);
  assert.equal(isBaiduNetdiskScreenshotCandidateDirectory([
    ...images, { name: "第1集.mp4", isDirectory: false },
  ], 1), false);
  assert.equal(isBaiduNetdiskScreenshotCandidateDirectory([
    ...images, { name: "子目录", isDirectory: true },
  ], 1), false);
});

test("browser-injected Baidu helpers run after serialization without module scope", () => {
  const isolate = <T>(helper: T): T => runInNewContext(`(${String(helper)})`) as T;
  const images = [
    { name: "a.png", isDirectory: false },
    { name: "b.jpg", isDirectory: false },
  ];

  assert.equal(isolate(isSupportedEpisodeVideoFileName)("第1集.mp4"), true);
  assert.equal(isolate(isBaiduNetdiskIncompleteProgressDirectoryName)("剧名-60%"), true);
  assert.equal(isolate(isGenericBaiduNetdiskMaterialDirectoryName)("1.成片"), true);
  assert.equal(
    isolate(planBaiduNetdiskSyncItem)({ isdir: 1 }),
    "transfer-directory-with-recursive-fallback",
  );
  assert.equal(
    isolate(areBaiduNetdiskFilesStrictlyIdentical)(
      { isdir: 0, md5: "same", size: 10 },
      { isdir: 0, md5: "same", size: 10 },
    ),
    true,
  );
  assert.equal(isolate(classifyBaiduNetdiskOwnershipProofName)("剪映.png"), "jianying");
  assert.equal(isolate(isBaiduNetdiskOwnershipProofDirectoryName)("工程文件"), true);
  assert.equal(isolate(baiduVideoSubtitleDirectoryPreference)("/剧名/有字幕"), 1);
  const isolatedDetector = isolate(isBaiduNetdiskScreenshotCandidateDirectory);
  assert.equal(isolatedDetector(images, 1), true);
  assert.equal(isolatedDetector([...images, { name: "第1集.mp4", isDirectory: false }], 1), false);
  const score = videoDirectoryCandidate({});
  assert.equal(isolate(compareRemoteVideoDirectoryCandidates)(score, score), 0);
  assert.equal(
    isolate(collapseIdenticalRemoteEpisodeAliases)([
      { index: 1, name: "剧名-第1集.mp4", path: "/剧名-第1集.mp4", size: 100 },
      { index: 1, name: "分集-1.mp4", path: "/分集-1.mp4", size: 100 },
    ]).files.length,
    1,
  );
});

test("collapses renamed remote episode copies only when their exact sizes match", () => {
  const matching = collapseIdenticalRemoteEpisodeAliases([
    { index: 1, name: "瘸腿-分集-1.mp4", path: "/瘸腿-分集-1.mp4", size: 162_214_707 },
    { index: 1, name: "全村笑我娶瘸腿姑娘-第1集.mp4", path: "/全村笑我娶瘸腿姑娘-第1集.mp4", size: 162_214_707 },
    { index: 2, name: "瘸腿-分集-2.mp4", path: "/瘸腿-分集-2.mp4", size: 155_608_678 },
    { index: 2, name: "全村笑我娶瘸腿姑娘-第2集.mp4", path: "/全村笑我娶瘸腿姑娘-第2集.mp4", size: 155_608_678 },
  ]);

  assert.deepEqual(matching.files.map((file) => file.index), [1, 2]);
  assert.ok(matching.files.every((file) => file.name.includes("第")));
  assert.equal(matching.ignored.length, 2);

  const conflicting = collapseIdenticalRemoteEpisodeAliases([
    { index: 1, name: "版本A-1.mp4", path: "/版本A-1.mp4", size: 100 },
    { index: 1, name: "版本B-1.mp4", path: "/版本B-1.mp4", size: 101 },
  ]);
  assert.equal(conflicting.files.length, 2);
  assert.equal(conflicting.ignored.length, 0);

  const differentHashes = collapseIdenticalRemoteEpisodeAliases([
    { index: 1, name: "版本A-1.mp4", path: "/版本A-1.mp4", size: 100, contentHash: "aaa" },
    { index: 1, name: "版本B-1.mp4", path: "/版本B-1.mp4", size: 100, contentHash: "bbb" },
  ]);
  assert.equal(differentHashes.files.length, 2);
});

test("reduces two renamed 1-60 sets to one complete 60-episode set", () => {
  const candidates = Array.from({ length: 60 }, (_, position) => position + 1).flatMap((index) => [
    {
      index,
      name: `瘸腿-分集-${index}.mp4`,
      path: `/瘸腿-分集-${index}.mp4`,
      size: 100_000_000 + index,
    },
    {
      index,
      name: `全村笑我娶瘸腿姑娘-第${index}集.mp4`,
      path: `/全村笑我娶瘸腿姑娘-第${index}集.mp4`,
      size: 100_000_000 + index,
    },
  ]);
  const resolved = collapseIdenticalRemoteEpisodeAliases(candidates);
  assert.equal(resolved.files.length, 60);
  assert.deepEqual(resolved.files.map((file) => file.index), Array.from({ length: 60 }, (_, index) => index + 1));
  assert.equal(resolved.ignored.length, 60);
});

test("accepts only one complete continuous AI-selected episode set", () => {
  const candidates = [
    { index: 1, name: "A-1.mp4", path: "/A-1.mp4", size: 100 },
    { index: 1, name: "B-1.mp4", path: "/B-1.mp4", size: 101 },
    { index: 2, name: "A-2.mp4", path: "/A-2.mp4", size: 200 },
    { index: 2, name: "B-2.mp4", path: "/B-2.mp4", size: 201 },
  ];
  assert.deepEqual(
    validateRemoteEpisodePathSelection(candidates, [
      { path: "/B-1.mp4", index: 1 },
      { path: "/B-2.mp4", index: 2 },
    ], 2)
      ?.map((file) => file.path),
    ["/B-1.mp4", "/B-2.mp4"],
  );
  assert.equal(
    validateRemoteEpisodePathSelection(candidates, [
      { path: "/A-1.mp4", index: 1 },
      { path: "/B-1.mp4", index: 1 },
    ], 2),
    undefined,
  );
  assert.equal(
    validateRemoteEpisodePathSelection(candidates, [{ path: "/A-1.mp4", index: 1 }], 2),
    undefined,
  );
});

test("uses a leading ordinal as the episode for segmented source names", () => {
  assert.equal(matchBaiduLeadingEpisodeIndex("1·三分钱的取舍.mp4"), 1);
  assert.equal(matchBaiduLeadingEpisodeIndex("14·桃-2-1.mp4"), 14);
  assert.equal(matchBaiduLeadingEpisodeIndex("58·桃-3-22.mp4"), 58);
  assert.equal(matchBaiduLeadingEpisodeIndex("桃-3-22.mp4"), undefined);
});

test("recognizes the complete 58-episode naming scheme from the reported Baidu share", () => {
  const names = Array.from({ length: 58 }, (_, offset) => {
    const episode = offset + 1;
    if (episode <= 10) return `${episode}·三分钱的取舍.mp4`;
    if (episode <= 13) return `${episode}·桃-1-${episode}.mp4`;
    if (episode <= 36) return `${episode}·桃-2-${episode - 13}.mp4`;
    return `${episode}·桃-3-${episode - 36}.mp4`;
  });

  assert.deepEqual(
    names.map(matchBaiduLeadingEpisodeIndex),
    Array.from({ length: 58 }, (_, offset) => offset + 1),
  );
});

test("only accepts root-level timestamped automation transfer directories", () => {
  const createdAt = Date.parse("2026-09-05T06:31:54.375Z");
  assert.equal(
    isAutomationTemporaryTransferPath("/九千罚单__ewfjCNKLmw__mto096h3", createdAt),
    true,
  );
  assert.equal(isAutomationTemporaryTransferPath("/九千罚单", createdAt), false);
  assert.equal(
    isAutomationTemporaryTransferPath("/用户目录/九千罚单__ewfjCNKLmw__mto096h3", createdAt),
    false,
  );
  assert.equal(
    isAutomationTemporaryTransferPath("/九千罚单__ewfjCNKLmw__not-time", createdAt),
    false,
  );
});

test("recognizes MP4 and MOV episode video suffixes case-insensitively", () => {
  assert.equal(isSupportedEpisodeVideoFileName("第1集.mp4"), true);
  assert.equal(isSupportedEpisodeVideoFileName("第2集.MOV"), true);
  assert.equal(isSupportedEpisodeVideoFileName("第3集.avi"), false);
});

test("excludes directories containing an incomplete percentage from remote resource scans", () => {
  assert.equal(isBaiduNetdiskIncompleteProgressDirectoryName("劫骨燃尽渡苍生-60%"), true);
  assert.equal(isBaiduNetdiskIncompleteProgressDirectoryName("劫骨燃尽渡苍生（60％）"), true);
  assert.equal(isBaiduNetdiskIncompleteProgressDirectoryName("剧名_99.5%"), true);
  assert.equal(isBaiduNetdiskIncompleteProgressDirectoryName("降薪50%后-总_splits"), false);
  assert.equal(isBaiduNetdiskIncompleteProgressDirectoryName("成片"), false);
  assert.equal(isBaiduNetdiskIncompleteProgressDirectoryName("100%完成"), false);
  assert.equal(isBaiduNetdiskIncompleteProgressDirectoryName("剧名-100%"), false);
  assert.equal(isBaiduNetdiskIncompleteProgressDirectoryName("剧名-60%修复版"), true);
});

test("recognizes numbered generic material directories instead of treating them as drama names", () => {
  assert.equal(isGenericBaiduNetdiskMaterialDirectoryName("成片"), true);
  assert.equal(isGenericBaiduNetdiskMaterialDirectoryName("1.成片"), true);
  assert.equal(isGenericBaiduNetdiskMaterialDirectoryName("01-正片"), true);
  assert.equal(isGenericBaiduNetdiskMaterialDirectoryName("2_ 视频"), true);
  assert.equal(isGenericBaiduNetdiskMaterialDirectoryName("(3)权属文件"), true);
  assert.equal(isGenericBaiduNetdiskMaterialDirectoryName("AI生成记录"), true);
  assert.equal(isGenericBaiduNetdiskMaterialDirectoryName("2.剧创"), true);
  assert.equal(isGenericBaiduNetdiskMaterialDirectoryName("来福的呼唤"), false);
});

function videoDirectoryCandidate(
  overrides: Partial<RemoteVideoDirectoryCandidateScore>,
): RemoteVideoDirectoryCandidateScore {
  return {
    validEpisodeSequence: true,
    materialDirectory: false,
    subtitlePreference: 0,
    preferredEpisodeDirectory: false,
    uniqueEpisodeCount: 8,
    recognizedVideoCount: 8,
    mp4Count: 8,
    depth: 1,
    path: "/剧名",
    ...overrides,
  };
}

test("a subtitled compilation cannot displace numbered episode files", () => {
  const candidates = [
    videoDirectoryCandidate({ path: "/剧名/有字幕总时长", subtitlePreference: 1,
      uniqueEpisodeCount: 0, recognizedVideoCount: 0, mp4Count: 1, validEpisodeSequence: false }),
    videoDirectoryCandidate({ path: "/剧名/剧集" }),
  ];
  candidates.sort(compareRemoteVideoDirectoryCandidates);
  assert.equal(candidates[0]?.path, "/剧名/剧集");
});

test("infers the highest continuous episode as total count", () => {
  assert.deepEqual(inspectContiguousEpisodeIndexes([3, 1, 2]), {
    episodeCount: 3,
    indexes: [1, 2, 3],
    missingIndexes: [],
    duplicateIndexes: [],
    valid: true,
  });
});

test("rejects a missing middle episode", () => {
  const result = inspectContiguousEpisodeIndexes([1, 2, 4]);
  assert.equal(result.episodeCount, 4);
  assert.deepEqual(result.missingIndexes, [3]);
  assert.equal(result.valid, false);
});

test("requires the sequence to start at episode one", () => {
  const result = inspectContiguousEpisodeIndexes([2, 3, 4]);
  assert.deepEqual(result.missingIndexes, [1]);
  assert.equal(result.valid, false);
});

test("rejects duplicate episode indexes", () => {
  const result = inspectContiguousEpisodeIndexes([1, 2, 3], [2]);
  assert.deepEqual(result.duplicateIndexes, [2]);
  assert.equal(result.valid, false);
});

test("rejects a listing without recognizable episode indexes", () => {
  const result = inspectContiguousEpisodeIndexes([]);
  assert.equal(result.episodeCount, 0);
  assert.equal(result.valid, false);
});

test("prefers a valid episode directory over a material directory with more mp4 clips", () => {
  const candidates = [
    videoDirectoryCandidate({
      validEpisodeSequence: false,
      materialDirectory: true,
      uniqueEpisodeCount: 8,
      recognizedVideoCount: 347,
      mp4Count: 347,
      path: "/九千罚单/素材",
    }),
    videoDirectoryCandidate({
      preferredEpisodeDirectory: true,
      path: "/九千罚单/成片",
    }),
  ];

  candidates.sort(compareRemoteVideoDirectoryCandidates);
  assert.equal(candidates[0]?.path, "/九千罚单/成片");
});

test("prefers a clean neutral episode directory over a numbered material directory", () => {
  const candidates = [
    videoDirectoryCandidate({
      materialDirectory: true,
      uniqueEpisodeCount: 80,
      recognizedVideoCount: 80,
      mp4Count: 80,
      path: "/九千罚单/素材",
    }),
    videoDirectoryCandidate({ path: "/九千罚单" }),
  ];

  candidates.sort(compareRemoteVideoDirectoryCandidates);
  assert.equal(candidates[0]?.path, "/九千罚单");
});

test("prefers an explicitly subtitled video directory over unsubtitled and neutral versions", () => {
  assert.equal(baiduVideoSubtitleDirectoryPreference("/四达这一炉羊，我不敢卖便宜/有字幕"), 1);
  assert.equal(baiduVideoSubtitleDirectoryPreference("/四达这一炉羊，我不敢卖便宜/无字幕"), -1);
  assert.equal(baiduVideoSubtitleDirectoryPreference("/四达这一炉羊，我不敢卖便宜/字幕"), 0);

  const candidates = [
    videoDirectoryCandidate({
      subtitlePreference: -1,
      uniqueEpisodeCount: 60,
      recognizedVideoCount: 60,
      mp4Count: 60,
      path: "/四达这一炉羊，我不敢卖便宜/无字幕",
    }),
    videoDirectoryCandidate({
      subtitlePreference: 1,
      uniqueEpisodeCount: 58,
      recognizedVideoCount: 58,
      mp4Count: 58,
      path: "/四达这一炉羊，我不敢卖便宜/有字幕",
    }),
    videoDirectoryCandidate({ path: "/四达这一炉羊，我不敢卖便宜/其他版本" }),
  ];

  candidates.sort(compareRemoteVideoDirectoryCandidates);
  assert.equal(candidates[0]?.path, "/四达这一炉羊，我不敢卖便宜/有字幕");
});

test("prefers the directory with the most episodes over a one-episode valid sequence", () => {
  const candidates = [
    videoDirectoryCandidate({
      validEpisodeSequence: true,
      uniqueEpisodeCount: 1,
      recognizedVideoCount: 1,
      mp4Count: 1,
      path: "/山风吹醒少年心/第1集30秒",
    }),
    videoDirectoryCandidate({
      validEpisodeSequence: false,
      uniqueEpisodeCount: 41,
      recognizedVideoCount: 41,
      mp4Count: 41,
      path: "/山风吹醒少年心/胖子有字",
    }),
  ];

  candidates.sort(compareRemoteVideoDirectoryCandidates);
  assert.equal(candidates[0]?.path, "/山风吹醒少年心/胖子有字");
});

test("native sparse selection downloads the missing episode rather than episodes 1 through 19", () => {
  const files = Array.from({ length: 51 }, (_, index) => ({ index: index + 1, name: `第${index + 1}集.mp4` }));
  assert.deepEqual(selectLeadingEpisodeFiles(files, undefined, [19]), [files[18]]);
  assert.deepEqual(selectLeadingEpisodeFiles(files, undefined, [19, 51]), [files[18], files[50]]);
  for (const numbers of [[], [0], [19, 19]]) assert.throws(() => selectLeadingEpisodeFiles(files, undefined, numbers), /集号无效/);
  assert.throws(() => selectLeadingEpisodeFiles(files, 19, [19]), /集号无效/);
});


test("both reported shares preserve ratio-labelled covers inside engineering folders",()=>{
 const select=runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
 for(const sample of [
  {directoryName:"封面和工程文件截图",names:["3：4.png","4：3.png"]},
  {directoryName:"封面和工程文件",names:["竖版封面3：4.png","横板封面4：3.png"]},
 ]){
  const result=select({imageNames:["1.png","2.png","第1集工程文件.png",...sample.names],directoryName:sample.directoryName,isResourceRoot:false,excludedScope:true,allowNamedInExcludedScope:true});
  assert.equal(result.kind,"named");assert.deepEqual([...result.names],sample.names);
 }
 const pending=select({imageNames:["a9f.png","b7c.png"],directoryName:"封面和工程文件",isResourceRoot:false,excludedScope:true,allowNamedInExcludedScope:true});
 assert.equal(pending.kind,"content");assert.equal(pending.names.length,2);
 assert.equal(select({imageNames:["a9f.png"],directoryName:"AI制作证明",isResourceRoot:false,excludedScope:true}).kind,"none");
});


test("titled ratio cover files override inherited ownership scope only inside a cover-labelled directory",()=>{
 const select=runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
 const names=["青岩劫，小女掌荒16：9.png","青岩劫，小女掌荒2：3.png"];
 const base={imageNames:names,directoryName:"封面-青岩劫，小女掌荒",isResourceRoot:false,excludedScope:true,allowNamedInExcludedScope:true};
 assert.equal(select(base).kind,"named");assert.deepEqual([...select(base).names],names);
 assert.equal(select({...base,directoryName:"人物图片"}).kind,"none");
});


test("dedicated cover children inside ownership folders remain explicit directories",()=>{
 const select=runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
 const base={imageNames:["130feb2e-7903-4b7f-be53-1e40a3942305.png"],directoryName:"封面",isResourceRoot:false,excludedScope:true,allowNamedInExcludedScope:true};
 assert.equal(select(base).kind,"directory");assert.equal(select({...base,allowNamedInExcludedScope:false}).kind,"none");
 assert.equal(select({...base,directoryName:"封面和工程文件"}).kind,"content");
});


test("Chinese 比 ratio names select real poster variants in mixed engineering folders",()=>{
 const select=runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
 const names=["3比4.png","4比3.png","16比9.png","7比10.png"];
 const result=select({imageNames:[...names,"ai生成记录1.png","剪映工程文件1.png"],directoryName:"封面+工程文件",isResourceRoot:false,excludedScope:true,allowNamedInExcludedScope:true});
 assert.equal(result.kind,"named");assert.deepEqual([...result.names],names);
});


test("resource-title image discovery reaches engineering/highlight folders but excludes proof and role scopes",()=>{
 const select=runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
 const options={imageNames:["清水照人心.png","清水照人心-1.png","清水照人心-第1集.png","陈大山.png"],resourceNames:["清水照人心"],directoryName:"工程",relativeDirectoryPath:"工程",isResourceRoot:false,excludedScope:true,allowNamedInExcludedScope:true};
 assert.equal(select(options).kind,"title");assert.deepEqual([...select(options).names],["清水照人心.png","清水照人心-1.png"]);
 assert.equal(select({...options,directoryName:"高光",relativeDirectoryPath:"高光",excludedScope:false}).kind,"title");
 for(const folder of["工程/人物信息","截图","权属"]){assert.equal(select({...options,directoryName:folder.split('/').at(-1)!,relativeDirectoryPath:folder}).kind,"none");}
 assert.equal(select({...options,directoryName:"AI制作证明",relativeDirectoryPath:"AI制作证明",allowNamedInExcludedScope:false}).kind,"none");
});
test("an unnamed cover directory keeps both orientations for download, with a separate fallback for unreadable names", () => {
 const select=runInNewContext(`(${selectBaiduPosterCandidates.toString()})`) as typeof selectBaiduPosterCandidates;
 const input={imageNames:["a.png","b.jpg"],directoryName:"原始图片",relativeDirectoryPath:"封面/原始图片",excludedScope:false,isResourceRoot:false,allowUnlabelledCandidates:true};
 assert.deepEqual([...select(input).names],input.imageNames);
 assert.equal(select({...input,relativeDirectoryPath:"其他资料/原图"}).kind,"unlabelled");
 assert.deepEqual([...select({...input,imageNames:["2∶3.png","7∶10.png"]}).names],["2∶3.png","7∶10.png"]);
 assert.equal(select({...input,relativeDirectoryPath:"人物形象/头像"}).kind,"none");
 assert.equal(select({...input,relativeDirectoryPath:"AI制作证明",excludedScope:true}).kind,"none");
});

test("prefers a full series over a subtitled compilation and joins disjoint episode batches", () => {
  const dir = (start: number, end: number, subtitlePreference = 0, materialDirectory = false) => ({
    path: `/剧名/${start}-${end}`,
    episodeFiles: Array.from({ length: end-start+1 }, (_, i) => ({ index: start+i })), materialDirectory, subtitlePreference,
  });
  const choose = runInNewContext(`(${chooseCompleteEpisodeDirectories.toString()})`) as typeof chooseCompleteEpisodeDirectories;
  const full = dir(1, 38);
  assert.equal(choose([dir(13, 13, 1), full], 38)[0], full);
  const ranges = [dir(13, 46), dir(47, 80), dir(1, 12)];
  assert.deepEqual(Array.from(choose([...ranges, dir(1, 3, 0, true)], 80)), ranges);
  const main = { ...dir(1, 2), path: "/剧/正片" };
  const third = { ...dir(3, 3), path: main.path + "/第3集" };
  assert.deepEqual(Array.from(choose([dir(1, 2), main, third, { ...dir(2, 2), path: main.path + "/第2集" }], 3)), [main, third]);
  assert.equal(choose([dir(1, 12), dir(12, 20)], 20).length, 0);
  assert.equal(choose([dir(1, 12), dir(14, 20)], 20).length, 0);
  assert.equal(choose([dir(1, 12, 1), dir(13, 20, -1)], 20).length, 0);
});

test("detects cross-episode duplicate bytes only with both size and a full Baidu checksum", () => {
  const checksum = "0cf6cc447v6b4aba4b1f1c8a84e3fbda";
  const episode = (index: number, contentHash?: string, size = 74381947) =>
    ({ index, name: "第" + index + "集.mp4", path: "/" + index + ".mp4", size, contentHash });
  assert.throws(() => assertDistinctBaiduEpisodeContent([
    episode(85, normalizeBaiduMd5(checksum)), episode(84, checksum),
  ]), /remote-episode-content-duplicate.*第84、85集/);
  for (const [a, b] of [
    [episode(1), episode(2)], [episode(1, "short"), episode(2, "short")],
    [episode(1, checksum), episode(1, checksum)], [episode(1, checksum), episode(2, checksum, 10)],
    [episode(1, checksum), episode(2, "0123456789abcdef0123456789abcdef")],
    [episode(1, checksum, 0), episode(2, checksum, 0)],
  ]) assert.doesNotThrow(() => assertDistinctBaiduEpisodeContent([a, b]));
  const dup = [episode(1, checksum), episode(2, checksum)];
  const distinct = [dup[0], episode(2, "0123456789abcdef0123456789abcdef")];
  assert.equal(validateRemoteEpisodePathSelection(dup, dup, 2), undefined);
  const directory = (path: string, episodeFiles: typeof dup) =>
    ({ path, episodeFiles, subtitlePreference: 0, materialDirectory: false });
  const original = directory("/完整但含重复", dup);
  const complete = directory("/另一完整版本", distinct);
  const incomplete = directory("/缺少一集", [distinct[1]]);
  const noDuplicates = (files: typeof dup) => !findDuplicateBaiduEpisodeContent(files, normalizeBaiduMd5).length;
  assert.deepEqual(chooseCompleteEpisodeDirectories([original, incomplete, complete], 2, noDuplicates), [complete]);
  assert.deepEqual(chooseCompleteEpisodeDirectories([original, incomplete], 2, noDuplicates), []);
});
