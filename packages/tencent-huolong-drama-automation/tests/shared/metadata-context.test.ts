import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { attachLocalMaterialRelease } from "@dramabridge/media-assets";
import { loadTencentHuolongMetadataContext } from "../../src/shared/metadata-context.js";
import { createTencentHuolongTaskFixture } from "../fixtures/task-fixture.js";

test("reads the original-title material, handles UTF-16, and excludes legal names", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-metadata-context-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = createTencentHuolongTaskFixture();
  task.playlet.title = "改名后的发布标题";
  const dir = path.join(root, task.originalTitle, "剧情资料");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "简介.txt"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("主人公林晚，靠刺绣手艺立身。", "utf16le")]));
  await writeFile(path.join(dir, "剧本1.txt"), "陈江河：日子一定会好起来。");
  await writeFile(path.join(dir, "版权声明.txt"), "法律联系人不应成为剧情主人公");
  let downloads = 0;
  const context = await loadTencentHuolongMetadataContext(task, {
    localMaterialRoot: root, ensureBaiduNetdiskResource: async () => { downloads++; throw Error("unused"); },
  });
  assert.ok(context?.includes("主人公林晚"));
  assert.ok(context!.indexOf("林晚") < context!.indexOf("陈江河"));
  assert.doesNotMatch(context!, /法律联系人|\ufffd/);
  assert.equal(downloads, 0);
  assert.equal(task.playlet.title, "改名后的发布标题");
});

test("fetches only missing text material and releases its download lease", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-download-context-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = createTencentHuolongTaskFixture();
  task.playlet.baiduPanResourceLink = "https://example.test/share";
  let released = false;
  const context = await loadTencentHuolongMetadataContext(task, {
    localMaterialRoot: root,
    ensureBaiduNetdiskResource: async request => {
      assert.equal(request.resourceName, task.originalTitle);
      assert.equal(request.downloadEpisodeVideos, false);
      assert.equal(request.requiredPosterImages, 0);
      assert.equal(request.requiredMetadataTextFiles, 1);
      const dir = path.join(root, task.originalTitle, "剧情资料");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "简介.txt"), "陈凡发现了卫生间后的暗道。");
      return attachLocalMaterialRelease({}, () => { released = true; });
    },
  });
  assert.match(context!, /陈凡/);
  assert.equal(released, true);
});

test("keeps later episode identity evidence even when early scripts exhaust the context budget", async t => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-late-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = createTencentHuolongTaskFixture();
  const dir = path.join(root, task.originalTitle, "剧情资料");
  await mkdir(dir, { recursive: true });
  for (let index = 1; index <= 13; index++) {
    await writeFile(path.join(dir, `剧本${index}.txt`), (index === 12 ? "人物：我（陈凡） 苏寒月\n" : "") + "我在调查卫生间后的暗道。".repeat(3000));
  }
  const context = await loadTencentHuolongMetadataContext(task, { localMaterialRoot: root });
  assert.match(context!, /人物：我（陈凡）/);
  assert.ok(context!.length <= 24_000);
});
