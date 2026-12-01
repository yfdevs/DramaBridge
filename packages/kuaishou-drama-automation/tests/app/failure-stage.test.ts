import assert from "node:assert/strict";
import test from "node:test";
import { classifyFailStage } from "../../src/app/runtime.js";
import { KuaishouDramaVariantFailures } from "../../src/automation/variant-results.js";
import { createKuaishouDramaPublishVariants } from "../../src/shared/publish-variants.js";

test("crop failures and grouped cover failures retain the upload stage", () => {
  const error = new Error("KUAISHOU_DRAMA_IMAGE_CROP_DIALOG_NOT_FOUND: short drama cover");
  assert.equal(classifyFailStage(error), "UPLOAD_FILE");
  const variants = createKuaishouDramaPublishVariants({ title: "测试", publishType: "广告" } as Parameters<typeof createKuaishouDramaPublishVariants>[0]);
  assert.equal(classifyFailStage(new KuaishouDramaVariantFailures([], [{ variant: variants[0]!, error }])), "UPLOAD_FILE");
  assert.equal(classifyFailStage(new Error("KUAISHOU_DRAMA_COVER_IMAGES_FAILED")), "UPLOAD_FILE");
  assert.equal(classifyFailStage(new Error("LOGIN_REQUIRED")), "LOGIN");
  assert.equal(classifyFailStage(new Error("FORM_INVALID")), "FILL_FORM");
});
