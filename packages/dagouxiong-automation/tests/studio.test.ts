import { test } from "node:test";
import assert from "node:assert/strict";
import { completeProject, firstFour, nextAction, planTour, screenshotName } from "../src/studio";
import { studioMessage } from "../src/log";

function fixture() {
  return {
    id: "project",
    folder: "videos",
    episodes: [10, 3, 1, 4, 2].map((number) => ({
      number,
      status: number === 10 ? "pending" : "complete",
      shots: [
        { id: "short", start: 0, end: 3 },
        { id: "long", start: 3, end: 10 },
      ],
    })),
    assets: ["character", "location", "prop"].flatMap((kind) =>
      [10, 1, 2, 3, 4].map((n) => ({
        id: kind + n,
        kind,
        episodes: [n],
        imageUrl: n === 10 ? "" : "image",
      })),
    ),
  };
}
test("process four sorted episodes and draw two distinct episodes and cards in either order", () => {
  const project = fixture();
  assert.equal(nextAction(project), null);
  assert.deepEqual(
    firstFour(project).map((e) => e.number),
    [1, 2, 3, 4],
  );
  const pairs = new Set<string>();
  for (let i = 0; i < 4; i++)
    for (let j = 0; j < 3; j++) {
      const plan = planTour(project, (limit) => (limit === 4 ? i : j));
      assert.deepEqual(
        plan.screenshots.map((e) => e.number),
        [1, 2, 3, 4],
      );
      const numbers = plan.episodes.map((e) => e.number);
      assert.equal(new Set(numbers).size, 2);
      assert.ok(numbers.every((n) => n >= 1 && n <= 4));
      assert.ok(plan.episodes.every((e) => e.shot.id === "long"));
      for (const { kind, cards } of plan.assets) {
        assert.deepEqual(
          cards.map((c) => c.id),
          numbers.map((n) => kind + n),
        );
      }
      pairs.add(numbers.join(","));
    }
  assert.equal(pairs.size, 12);
});
test("missing pictures and missing analysis use different tasks", () => {
  const project = fixture();
  project.assets[1].imageUrl = "";
  assert.equal(nextAction(project), "assets");
  project.assets[2].imageUrl = project.assets[3].imageUrl = "";
  assert.throws(() => planTour(project), /人物资产/);
  project.episodes[3].status = "pending";
  assert.equal(nextAction(project), "reconstruct");
});
test("reject incomplete footage", () => {
  const project = fixture();
  project.episodes[2].shots.pop();
  project.episodes[4].shots.pop();
  assert.deepEqual(
    planTour(project, () => 0).episodes.map((e) => e.number),
    [3, 4],
  );
  project.episodes[1].shots.pop();
  assert.throws(() => planTour(project), /5 秒/);
  project.episodes.length = 3;
  assert.throws(() => firstFour(project), /四集/);
});

test("a partial job with enough usable pictures is recorded without billing another call", async () => {
  const project = fixture();
  project.assets[1].imageUrl = "";
  let calls = 0;
  const logs: string[] = [];
  const plan = await completeProject(project, async action => {
    calls++;
    assert.equal(action, "assets");
    return { ...project, job: { id: "a", status: "partial", message: "仍有未完成项目，可继续处理",
      errors: [{ assetId: "character1", message: "请求超时" }] } };
  }, (_, message) => logs.push(message));
  assert.equal(calls, 1);
  assert.ok(logs.some(line => line.includes("character1") && line.includes("请求超时")));
  assert.ok(!plan.assets[0].cards.some(card => card.id === "character1"));
  assert.deepEqual([screenshotName(), ...plan.screenshots.map(e => screenshotName(e.number))], [
    "剧创_人物资产.png", "剧创_第1集.png", "剧创_第2集.png", "剧创_第3集.png", "剧创_第4集.png",
  ]);
});

test("only unfinished episodes are selected for a single retry", async () => {
  const project = fixture();
  for (const e of firstFour(project)) e.status = "pending";
  const calls: number[][] = [];
  await completeProject(project, async (action, numbers) => {
    assert.equal(action, "reconstruct");
    calls.push(numbers);
    for (const e of firstFour(project)) e.status = calls.length === 1 && e.number === 3 ? "failed" : "complete";
    return { ...project, job: { id: "job", status: calls.length === 1 ? "partial" : "complete", message: "" } };
  }, () => {});
  assert.deepEqual(calls, [[1, 2, 3, 4], [3]]);
});

test("blocked jobs and repeated errors stop with a specific diagnosis and no secret", async () => {
  for (const [status, message, expected] of [
    ["needs_funding", "余额不足", 1], ["partial", "无权限", 1], ["partial", "超时", 2],
  ] as const) {
    const project = fixture();
    project.episodes[2].status = "failed";
    let calls = 0;
    await assert.rejects(completeProject(project, async () => {
      calls++;
      return { ...project, job: { id: "job", status, message, errors: [{ episode: 1, message }] } };
    }, () => {}), new RegExp(message));
    assert.equal(calls, expected);
  }
  assert.doesNotMatch(studioMessage("Authorization: Bearer private-value apiKey=key-value"), /private-value|key-value/);
});
