import assert from "node:assert/strict";
import test from "node:test";

import { failStage, iqiyiBaiduMaterialRequirements } from "../../src/app/runtime.js";

test("classifies actual preparation, form and submit result failures by code before message text", () => {
  assert.equal(failStage("IQIYI_DRAMA_MATERIAL_PREPARATION_TIMEOUT: 工程图识别", "FILL_FORM"), "UPLOAD_FILE");
  assert.equal(failStage("EBUSY: resource busy or locked", "FILL_FORM"), "UPLOAD_FILE");
  assert.equal(failStage("IQIYI_DRAMA_FORM_INVALID: 文件不能为空", "OTHER"), "FILL_FORM");
  assert.equal(failStage("IQIYI_DRAMA_SUBMIT_FAILED: 文件已存在", "OTHER"), "SUBMIT");
  assert.equal(failStage("IQIYI_DRAMA_SUBMIT_RESULT_UNCONFIRMED: 检查提交", "FILL_FORM"), "RECOGNIZE_RESULT");
});

test("does not require Baidu ownership materials before iQiyi review submission", () => {
  assert.deepEqual(iqiyiBaiduMaterialRequirements(), {
    discoverProofs: "ownership",
    forceAssetDownload: false,
    requiredOwnership: { minimumImages: 0 },
    requiredOwnershipFiles: 0,
    requiredPosterImages: 1,
    requireAllDiscoveredAssets: false,
  });
});
