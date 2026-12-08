import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { allocateRepairAssets, assetVersion, checkedRepairRun, publishRepairAnalysis, publishRepairEdit } from "../../electron/platforms/pinduoduo-drama/repair-assets";

test("同剧同集并发分析独立归档，保留旧版成片并校验视频编号", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "repair-assets-"));
  try {
    const fields = { 剧名: "假面夫妻动真心", 第几集: "43", 视频ID: "123" };
    const [work, next] = await Promise.all([allocateRepairAssets(root, fields), allocateRepairAssets(root, fields)]);
    assert.notEqual(work, next);
    const run = work;
    const historical = path.join(next, "video-review-" + randomUUID());
    await mkdir(historical);
    assert.equal(await checkedRepairRun(root, "123", historical), historical);
    assert.equal(await checkedRepairRun(root, "123", run), run);
    await assert.rejects(checkedRepairRun(root, "456", run));
    await writeFile(path.join(run, "report.md"), "分析结果");
    await publishRepairAnalysis(run);
    const version = assetVersion(run)!;
    assert.equal(await readFile(path.join(version, "假面夫妻动真心-第43集-分析报告.md"), "utf8"), "分析结果");
    for (const text of ["初剪", "复剪"]) {
      const file = path.join(run, text + ".mp4");
      await writeFile(file, text);
      const output = await publishRepairEdit(run, file);
      assert.equal(await readFile(output, "utf8"), text);
    }
    assert.equal(await readFile(path.join(version, "假面夫妻动真心-第43集-修改版.mp4"), "utf8"), "初剪");
  } finally { await rm(root, { recursive: true, force: true }); }
});
