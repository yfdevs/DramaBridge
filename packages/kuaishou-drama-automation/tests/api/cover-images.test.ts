import assert from "node:assert/strict";
import test from "node:test";
import { loadKuaishouUploadedCovers } from "../../src/api/cover-images.js";
import type { KuaishouDramaHttpClient } from "../../src/api/http-client.js";

function clientFor(data: unknown): KuaishouDramaHttpClient {
  return {
    async get(path) {
      assert.equal(path, "/dramaAiRpa/kuaishou/dramaExtraInfo/images/detailByDramaId?dramaId=901");
      return data as never;
    },
    async post() { throw new Error("unexpected mutation"); },
  };
}

test("reads each uploaded cover and ignores only unversioned legacy material", async () => {
  assert.deepEqual(await loadKuaishouUploadedCovers(clientFor({ code: 0, data: { imagesJson: [
    { url: "https://example.com/legacy.jpg" },
    { version: 1, kind: "drama", url: "https://example.com/landscape.jpg", fileName: "封面" },
    { version: 2, kind: "episode", url: "https://example.com/portrait.jpg" },
  ] } }), 901), [
    { version: 1, kind: "drama", url: "https://example.com/landscape.jpg" },
    { version: 2, kind: "episode", url: "https://example.com/portrait.jpg" },
  ]);
  assert.deepEqual(await loadKuaishouUploadedCovers(clientFor({ code: 0, data: null }), 901), []);
});

test("does not silently replace unreadable, invalid or ambiguous user cover choices", async () => {
  for (const response of [
    { code: -1, msg: "backend unavailable" },
    { code: 0, data: { imagesJson: "broken" } },
    { code: 0, data: { imagesJson: [{ version: 2, url: "https://example.com/cover.jpg" }] } },
    { code: 0, data: { imagesJson: [{ version: 2, kind: "drama", url: "file:///local.jpg" }] } },
    { code: 0, data: { imagesJson: [1, 2].map(() => ({ version: 2, kind: "drama", url: "https://example.com/cover.jpg" })) } },
  ]) {
    await assert.rejects(loadKuaishouUploadedCovers(clientFor(response), 901), /KUAISHOU_DRAMA_COVER_IMAGES_FAILED/);
  }
  const client = clientFor(null);
  client.get = async () => { throw new Error("network down"); };
  await assert.rejects(loadKuaishouUploadedCovers(client, 901), /KUAISHOU_DRAMA_COVER_IMAGES_FAILED/);
});
