import assert from "node:assert/strict";
import test from "node:test";
import { repairPrompt } from "../../src/platforms/pinduoduo-drama/repair-prompt";

for (const goal of ["download", "edit", "handoff"]) {
  test("PDD prompt keeps the requested scope and goal for " + goal, () => {
    const titles = ["春天", '重逢 "第二季"'];
    const auto = repairPrompt("账号甲", goal);
    const list = repairPrompt("账号甲", goal, titles);
    assert.match(auto, goal === "handoff" ? /没有可领取/ : /只处理一部/);
    assert.match(list, /仅按下方名单/);
    assert.deepEqual(list.split("\n").slice(-2).map(item => JSON.parse(item)), titles);
    for (const prompt of [auto, list]) {
      assert.match(prompt, /pdd-repair.*账号甲/);
      assert.doesNotMatch(prompt, /pdd_next_repair|pdd_prepare_drama|allowRebuild/);
      if (goal === "download") {
        assert.match(prompt, /只下载/);
        assert.doesNotMatch(prompt, /验收|上传|重建/);
      }
      if (goal === "edit") assert.match(prompt, /预览.*不要提交验收、上传或替换/);
      if (goal === "handoff") assert.match(prompt, /删除原剧并重建仅限我已明确授权的范围/);
    }
  });
}
