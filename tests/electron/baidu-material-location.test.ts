import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { baiduDownloadMaterialRoot, BAIDU_NETDISK_EXTERNAL_DIRECTORY } from "../../electron/platforms/baidu-netdisk/material-location";

test("YouTube source dramas live directly below the global material root", () => {
  const globalRoot = path.resolve("test-global-materials");
  const root = baiduDownloadMaterialRoot(globalRoot, "https://pan.baidu.com/s/test?pwd=1234", "youtube-drama");
  assert.equal(root, globalRoot);
  assert.equal(path.join(root, "示例短剧"), path.join(globalRoot, "示例短剧"));
  assert.equal(root.includes(BAIDU_NETDISK_EXTERNAL_DIRECTORY), false);
});

test("public external API downloads retain their separate share directories", () => {
  const globalRoot = path.resolve("test-global-materials");
  const first = baiduDownloadMaterialRoot(globalRoot, "first-share");
  assert.equal(path.dirname(first), path.join(globalRoot, BAIDU_NETDISK_EXTERNAL_DIRECTORY));
  assert.equal(first, baiduDownloadMaterialRoot(globalRoot, "first-share"));
  assert.notEqual(first, baiduDownloadMaterialRoot(globalRoot, "second-share"));
});
