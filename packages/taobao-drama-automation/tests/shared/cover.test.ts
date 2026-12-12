import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { DramaAiClient, ImageGenerationOptions } from "@dramabridge/ai";
import { readImageDimensions } from "@dramabridge/media-assets";
import { prepareTaobaoCollectionCover } from "../../src/shared/cover.js";
import type { TaobaoCollectionMetadata } from "../../src/shared/types.js";

test("generates a 1440x1920 cover with crop margin and only reuses correctly sized cache", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "taobao-cover-test-"));
  const requests: ImageGenerationOptions[] = [];
  const client: DramaAiClient = {
    async generateImage(request) {
      requests.push(request);
      return { model: "test", images: [{
        data: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"><rect width="10" height="20" fill="orange"/></svg>'),
        mimeType: "image/svg+xml",
      }] };
    },
    async analyzeImages() { throw new Error("unused"); },
    async generateText() { throw new Error("unused"); },
  };
  const metadata: TaobaoCollectionMetadata = {
    title: "逆风翻盘", summary: "女主重新出发改变人生。", episodeCount: 60,
    shortDramaType: "AI动漫短剧", shortDramaTags: ["3D漫"], audience: "女",
  };
  const task = { id: "cover-test", originalTitle: metadata.title, ...metadata };
  const options = { aiClientFactory: () => client, aiImageModel: "test", assetDownloadDir: root,
    localMaterialRoot: path.join(root, "materials") };
  try {
    const cover = await prepareTaobaoCollectionCover(task, metadata, options);
    assert.deepEqual(await readImageDimensions(cover), { width: 1440, height: 1920 });
    assert.equal(path.basename(cover), "taobao-cover-1440x1920.jpg");
    assert.equal(requests[0]?.size, "1440x1920");
    assert.match(requests[0]!.prompt, /3:4/);
    assert.equal(await prepareTaobaoCollectionCover(task, metadata, options), cover);
    assert.equal(requests.length, 1);
    // A mis-sized cache must not reintroduce the exact-minimum crop rejection.
    await writeFile(cover, '<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="1440"><rect width="1080" height="1440" fill="red"/></svg>');
    assert.equal(await prepareTaobaoCollectionCover(task, metadata, options), cover);
    assert.equal(requests.length, 2);
    assert.deepEqual(await readImageDimensions(cover), { width: 1440, height: 1920 });
  } finally { await rm(root, { recursive: true, force: true }); }
});
