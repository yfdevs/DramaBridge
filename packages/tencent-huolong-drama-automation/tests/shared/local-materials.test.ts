import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { ensureTencentHuolongTaskResource } from "../../src/app/runtime.js";
import { prepareTencentHuolongRequiredMaterials, resolveTencentHuolongProductionProcessFiles, validateTencentHuolongTaskMaterialReferences } from
  "../../src/shared/local-materials.js";
import { createTencentHuolongTaskFixture } from "../fixtures/task-fixture.js";

test("recognizes mixed project files and explicit process evidence without counting covers or portraits", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-materials-"));
  assert.ok(path.resolve(root).startsWith(path.resolve(tmpdir()) + path.sep));
  try {
    const task = createTencentHuolongTaskFixture();
    task.playlet.productionProcessFiles = [];
    task.playlet.episodeCount = 3;
    const resource = path.join(root, task.originalTitle);
    for (const name of ["封面和工程文件", "提示词", "人物"]) await mkdir(path.join(resource, name), { recursive: true });
    for (let index = 1; index <= 4; index++) {
      await writeFile(path.join(resource, "封面和工程文件", `工程文件${index}.png`), `engineering-${index}`);
      await writeFile(path.join(resource, "提示词", `${index}.png`), `prompt-${index}`);
      await writeFile(path.join(resource, "人物", `角色${index}.png`), "portrait");
    }
    for (const ratio of ["2：3", "3：4", "16：9"]) await writeFile(path.join(resource, "封面和工程文件", `${ratio}.png`), "cover");
    for (let index = 1; index <= 3; index++) await writeFile(path.join(resource, `${index}.mp4`), "fixture");
    assert.equal((await resolveTencentHuolongProductionProcessFiles(task, { localMaterialRoot: root })).length, 8);
    await prepareTencentHuolongRequiredMaterials(task, { localMaterialRoot: root });
    assert.equal(task.playlet.productionProcessFiles.length, 8);
    assert.ok(task.playlet.productionProcessFiles.every(file => !/[：:]/.test(path.basename(file))));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("fills partial supplied evidence from standardized AI proof files and deduplicates", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-proofs-"));
  assert.ok(path.resolve(root).startsWith(path.resolve(tmpdir()) + path.sep));
  try {
    const task = createTencentHuolongTaskFixture();
    const directory = path.join(root, task.originalTitle, "AI制作证明");
    await mkdir(directory, { recursive: true });
    for (let index = 1; index <= 7; index++) await writeFile(path.join(directory, `${index}.jpg`), `proof-${index}`);
    const found = await resolveTencentHuolongProductionProcessFiles(task, { localMaterialRoot: root });
    assert.equal(found.length, 8);
    task.playlet.productionProcessFiles = found;
    assert.deepEqual(await resolveTencentHuolongProductionProcessFiles(task, { localMaterialRoot: root }), found);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("requests proof candidates only until the eight required process images are available", async () => {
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
  assert.equal(requested?.discoverProofs, undefined);
});

test("duplicate copies and standardized generic ownership names cannot satisfy the eight-image requirement", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "huolong-duplicate-proofs-"));
  assert.ok(path.resolve(root).startsWith(path.resolve(tmpdir()) + path.sep));
  try {
    const task = createTencentHuolongTaskFixture();
    task.playlet.productionProcessFiles = [];
    const directory = path.join(root, task.originalTitle, "权属文件");
    await mkdir(directory, { recursive: true });
    for (let index = 1; index <= 8; index++) {
      await writeFile(path.join(directory, `工程文件${index}.png`), "identical-image");
      await writeFile(path.join(directory, `${task.originalTitle} - 权属工程文件${index}.png`), `unverified-${index}`);
    }
    const found = await resolveTencentHuolongProductionProcessFiles(task, { localMaterialRoot: root });
    assert.equal(found.length, 1, "only one unique explicitly named screenshot; generic renamed images still need content verification");
  } finally { await rm(root, { recursive: true, force: true }); }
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
