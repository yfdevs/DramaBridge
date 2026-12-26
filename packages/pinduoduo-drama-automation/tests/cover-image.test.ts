import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import sharp from "sharp";
import { identicalCoverPixels, confirmPlatformCover } from "../src/repair/cover-image.js";

test("cover identity accepts identical decoded pixels across encodings and rejects merely similar images", async () => {
  const image = sharp({ create: { width: 90, height: 120, channels: 3, background: "red" } });
  const first = await image.clone().png({ compressionLevel: 0 }).toBuffer();
  const second = await image.clone().png({ compressionLevel: 9 }).toBuffer();
  assert.notDeepEqual(first, second);
  assert.equal(await identicalCoverPixels(first, second), true);
  const other = await sharp({ create: { width: 90, height: 120, channels: 3, background: "#fe0000" } }).png().toBuffer();
  assert.equal(await identicalCoverPixels(first, other), false);
  await assert.rejects(identicalCoverPixels(Buffer.from("server error"), Buffer.from("server error")));
});

test("an expired upload URL uses only the exact accepted local cover to confirm the permanent CDN copy", async t => {
  const root = await mkdtemp(join(tmpdir(), "pdd-cover-identity-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "cover.png");
  const bytes = await sharp({ create: { width: 90, height: 120, channels: 3, background: "red" } }).png().toBuffer();
  await writeFile(file, bytes);
  const sha = createHash("sha256").update(bytes).digest("hex");
  t.mock.method(globalThis, "fetch", async url => String(url).includes("pfs01")
    ? new Response(null, { status: 404 }) : new Response(new Uint8Array(bytes)));
  assert.equal(await confirmPlatformCover("https://pfs01.pinduoduo.com/upload", "https://uimg.pddugc.com/cover", { file, sha }), true);
  await assert.rejects(confirmPlatformCover("https://pfs01.pinduoduo.com/upload", "https://uimg.pddugc.com/cover", { file, sha: "0".repeat(64) }), /版本无法验证/);
  await assert.rejects(confirmPlatformCover("https://evil.example/upload", "https://uimg.pddugc.com/cover", { file, sha }), /平台封面/);
});
