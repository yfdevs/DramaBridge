import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DramaAiClient } from "@dramabridge/ai";

import { ensureTencentHuolongTaskResource } from "../../src/app/runtime.js";
import { classifyTencentHuolongProductionImages, resolveTencentHuolongProductionProcessFiles, validateTencentHuolongTaskMaterialReferences } from
  "../../src/shared/local-materials.js";
import { createTencentHuolongTaskFixture } from "../fixtures/task-fixture.js";

test("examines every image by content across folders, misleading names, and supplied URLs", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-categories-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = createTencentHuolongTaskFixture();
  const dir = path.join(root, task.originalTitle, "人物", "成片");
  await mkdir(dir, { recursive: true });
  const sample = await readFile(new URL("../../../media-assets/models/clip-q8/self-test.png", import.meta.url));
  task.playlet.productionProcessFiles = [`data:image/png;base64,${sample.toString("base64")}`];
  // The local self-test poster has no editor. Exercise the image-only AI fallback
  // with different byte identities, plus a byte-identical copy of the supplied image.
  for (let i = 0; i < 9; i++) {
    await writeFile(path.join(dir, `海报-${i}.png`), Buffer.concat([sample, Buffer.from([i])]));
  }
  await writeFile(path.join(dir, "剪映工程文件.png"), sample);
  let calls = 0;
  const aiClient = { analyzeImages: async () => {
    calls++;
    return { finishReason: "stop", model: "fixture", text: JSON.stringify({
      isEngineeringScreenshot: true, jianyingLabelVisible: calls % 2 === 0,
    }) };
  }} as DramaAiClient;
  const groups = await classifyTencentHuolongProductionImages(task, {
    localMaterialRoot: root, assetDownloadDir: path.join(root, "runtime"), aiClient,
  });
  assert.equal(calls, 10);
  assert.equal(groups.jianying.length, 5);
  assert.equal(groups.juchuang.length, 5);
});

test("excludes ordinary images even when named or supplied as engineering proof", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-non-proof-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const task = createTencentHuolongTaskFixture();
  const dir = path.join(root, task.originalTitle, "AI制作证明");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "剪映工程文件.png");
  await writeFile(file, await readFile(new URL("../../../media-assets/models/clip-q8/self-test.png", import.meta.url)));
  await writeFile(path.join(dir, "剧创截图.png"), "invalid");
  task.playlet.productionProcessFiles = [file];
  assert.deepEqual(await resolveTencentHuolongProductionProcessFiles(task, { localMaterialRoot: root }), []);
});

test("requests all images even if eight process references already exist", async () => {
  const task = createTencentHuolongTaskFixture();
  let requested: Record<string, unknown> | undefined;
  await ensureTencentHuolongTaskResource(task, {
    localMaterialRoot: "D:/materials",
    ensureBaiduNetdiskResource: async request => { requested = request; },
  });
  assert.equal(requested?.downloadAssetMaterials, true);
  assert.equal(requested?.discoverProofs, "production");
  task.playlet.productionProcessFiles = Array.from({ length: 8 }, (_, i) => `https://example.test/${i}.jpg`);
  await ensureTencentHuolongTaskResource(task, {
    localMaterialRoot: "D:/materials",
    ensureBaiduNetdiskResource: async request => { requested = request; },
  });
  assert.equal(requested?.discoverProofs, "production");
});

test("accepts the task-provided cost analysis reference before netdisk download", () => {
  const task = createTencentHuolongTaskFixture();

  assert.doesNotThrow(() => validateTencentHuolongTaskMaterialReferences(task));
});

test("rejects a missing cost analysis commitment before netdisk download", () => {
  const task = createTencentHuolongTaskFixture();
  task.playlet.costAnalysisFiles = [];

  assert.throws(
    () => validateTencentHuolongTaskMaterialReferences(task),
    /成本配置分析（承诺函）至少需要1个，实际=0/u,
  );
});

test("does not require a task-provided non-infringement commitment", () => {
  const task = createTencentHuolongTaskFixture();

  assert.equal("nonInfringementCommitmentFiles" in task.playlet, false);
  assert.doesNotThrow(() => validateTencentHuolongTaskMaterialReferences(task));
});

test("only reports a missing task-provided cost analysis commitment", () => {
  const task = createTencentHuolongTaskFixture();
  task.playlet.costAnalysisFiles = [];

  assert.throws(
    () => validateTencentHuolongTaskMaterialReferences(task),
    (error: unknown) => error instanceof Error
      && error.message.includes("成本配置分析（承诺函）至少需要1个，实际=0")
      && !error.message.includes("不侵权承诺函"),
  );
});

test("does not start a netdisk download when contract material references are missing", async () => {
  const task = createTencentHuolongTaskFixture();
  task.playlet.costAnalysisFiles = [];
  let downloadCalls = 0;

  await assert.rejects(
    () => ensureTencentHuolongTaskResource(task, {
      localMaterialRoot: "D:\\materials",
      ensureBaiduNetdiskResource: async () => {
        downloadCalls += 1;
      },
    }),
    /成本配置分析（承诺函）至少需要1个，实际=0/u,
  );
  assert.equal(downloadCalls, 0);
});
