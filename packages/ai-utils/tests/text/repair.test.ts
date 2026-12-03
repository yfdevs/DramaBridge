import assert from "node:assert/strict";
import test from "node:test";
import { repairRejectedText } from "../../src/index.js";

test("local cleanup takes precedence and model outputs must be valid and changed", async () => {
  const requested: string[] = [];
  const options = {
    field: "姓名", reason: "含特殊字符", rules: "两个汉字", value: "沈·悦",
    clean: (text: string) => text.replace("·", ""),
    isValid: (text: string) => /^[\u4e00-\u9fff]{2}$/u.test(text),
    models: [async (prompt: string) => { requested.push(prompt); return "沈月"; }],
  };
  assert.equal(await repairRejectedText(options), "沈悦");
  assert.equal(requested.length, 0);
  assert.equal(await repairRejectedText({ ...options, value: "沈悦", models: [
    async () => { throw new Error("offline"); }, ...options.models,
  ] }), "沈月");
  assert.equal(requested.length, 1);
  await assert.rejects(repairRejectedText({ ...options, value: "沈悦", models: [
    async () => "沈悦", async () => "副标题：沈悦",
  ] }), /TEXT_REPAIR_FAILED.*姓名/);
});
