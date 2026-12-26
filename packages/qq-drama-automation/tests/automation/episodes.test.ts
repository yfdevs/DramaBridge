import assert from "node:assert/strict";
import test from "node:test";

import { parseEpisodeUploadStatus } from "../../src/automation/steps/episodes.js";

test("recognizes the QQ completion header from task 3376", () => {
  const header = "上传剧集视频 视频已完成 37/37 集 已添加 37 / 37 集 · 如需增加集数，请返回上一步调整";
  assert.equal(parseEpisodeUploadStatus(header, 37).status, "succeeded");
  assert.equal(parseEpisodeUploadStatus("视频已完成\n137 / 137 集", 137).status, "succeeded");
});

test("keeps legacy QQ completion messages working", () => {
  assert.equal(parseEpisodeUploadStatus("37/37 集已完成", 37).status, "succeeded");
  assert.equal(parseEpisodeUploadStatus("全部 37 集上传完成", 37).status, "succeeded");
  assert.equal(parseEpisodeUploadStatus("65/70 集已完成，4 集处理中", 70).status, "processing");
});

test("requires both video counts to match the task, independent of files added", () => {
  for (const header of [
    "已添加 37 / 37 集",
    "视频已完成 36/37 集 已添加 37 / 37 集",
    "视频已完成 37/38 集 已添加 37 / 37 集",
    "视频已完成 36/36 集",
    "全部 137 集上传完成",
    "上传剧集视频",
  ]) {
    assert.notEqual(parseEpisodeUploadStatus(header, 37).status, "succeeded", header);
  }
});

test("failure and processing signals take precedence over completion", () => {
  const header = "视频已完成 37/37 集";
  assert.equal(parseEpisodeUploadStatus(header + " · 1 集失败", 37).status, "failed");
  assert.equal(parseEpisodeUploadStatus(header, 37, "格式错误").status, "failed");
  assert.equal(parseEpisodeUploadStatus(header + " · 1 集处理中", 37).status, "processing");
});
