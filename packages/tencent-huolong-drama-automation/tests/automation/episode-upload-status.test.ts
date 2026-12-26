import assert from "node:assert/strict";
import test from "node:test";
import type { Page } from "playwright";

import {
  findFailedEpisodeUploads,
  canRetryEmptyEpisodeSelection,
  uploadTencentHuolongEpisodePages,
} from "../../src/automation/publish-runner.js";

test("finds failed episode rows without treating successful rows as failed", () => {
  assert.deepEqual(findFailedEpisodeUploads([
    { episodeNumber: "1", title: "车位风波 - 第1集", statuses: ["上传失败"] },
    { episodeNumber: "2", title: "车位风波 - 第2集", statuses: ["上传成功"] },
    { episodeNumber: "3", title: "车位风波 - 第3集", statuses: ["上传失败"] },
    { episodeNumber: "4", title: "车位风波 - 第4集", statuses: ["视频转码失败，请删除重新上传"] },
  ]), [
    { episodeNumber: "1", title: "车位风波 - 第1集" },
    { episodeNumber: "3", title: "车位风波 - 第3集" },
    { episodeNumber: "4", title: "车位风波 - 第4集" },
  ]);
});

test("stalled uploads stop, but changing progress keeps existing rows alive without reselection", async t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  for (const progressing of [false, true]) {
    now = 0;
    let selections = 0;
    let reloads = 0;
    const page = {
      url: () => "https://mp.v.qq.com/kairos/publish/cid/vid?batch=1&cid=stalled",
      locator: (selector: string) => selector === "section[data-g-index]" ? {
        evaluateAll: async () => selections ? [{ episodeNumber: "1", title: "第1集",
          statuses: [progressing && now >= 180_000 ? "视频转码失败" : "上传中"],
          progress: progressing ? String(Math.floor(now / 30_000)) : "21.4" }] : [],
      } : {
        waitFor: async () => {},
        evaluate: async () => ({ limit: 2, saved: 0, disabled: false }),
        setInputFiles: async () => { selections++; },
      },
      getByText: () => ({ filter: () => ({ allInnerTexts: async () => [] }) }),
      waitForTimeout: async (ms: number) => { now += ms; },
      reload: async () => { reloads++; },
    } as unknown as Page;
    await assert.rejects(uploadTencentHuolongEpisodePages(page, ["第1集.mp4"], { episodeUploadStallTimeoutMinutes: 1 }),
      progressing ? /EPISODE_UPLOAD_FAILED/ : /EPISODE_UPLOAD_STALLED/);
    assert.equal(selections, 1);
    assert.equal(reloads, 0);
    assert.ok(progressing ? now >= 180_000 : now < 120_000);
  }
});

test("empty batches reload twice; partial batches retain their page without reselection", async t => {
  let now = 0;
  t.mock.method(Date, "now", () => now);
  for (const partial of [false, true]) {
    let selections = 0;
    let reloads = 0;
    const page = {
      url: () => "https://mp.v.qq.com/kairos/publish/cid/vid?batch=1&cid=test",
      locator: (selector: string) => selector === "section[data-g-index]" ? {
        evaluateAll: async () => partial && selections ? [{ episodeNumber: "1", title: "第1集", statuses: ["上传成功"] }] : [],
      } : {
        waitFor: async () => {},
        evaluate: async () => ({ limit: 2, saved: 0, disabled: false, selectedFiles: selections ? 2 : 0 }),
        setInputFiles: async () => { selections++; },
      },
      getByText: () => ({ filter: () => ({ allInnerTexts: async () => [] }) }),
      waitForTimeout: async (ms: number) => { now += ms; },
      reload: async () => { reloads++; },
    } as unknown as Page;
    await assert.rejects(uploadTencentHuolongEpisodePages(page, ["第1集.mp4", "第2集.mp4"], {}),
      partial ? /EPISODE_UPLOAD_SELECTION_INCOMPLETE/ : /EPISODE_UPLOAD_SELECTION_EMPTY/);
    assert.equal(selections, partial ? 1 : 3);
    assert.equal(reloads, partial ? 0 : 2);
  }
});

test("retries only a confirmed empty selection, at most twice", () => {
  const empty = new Error("EPISODE_UPLOAD_SELECTION_EMPTY: 0/37");
  assert.equal(canRetryEmptyEpisodeSelection(empty, [], 0), true);
  assert.equal(canRetryEmptyEpisodeSelection(empty, [], 1), true);
  assert.equal(canRetryEmptyEpisodeSelection(empty, [], 2), false);
  assert.equal(canRetryEmptyEpisodeSelection(empty, [{ episodeNumber: "61", title: "第61集", statuses: ["上传中"] }], 0), false);
  for (const code of ["EPISODE_UPLOAD_SELECTION_INCOMPLETE", "EPISODE_UPLOAD_FAILED", "EPISODE_UPLOAD_TIMEOUT", "EPISODE_UPLOAD_REJECTED"]) {
    assert.equal(canRetryEmptyEpisodeSelection(new Error(`${code}: error`), [], 0), false);
  }
});

test("50009 recovery requires a single in-batch rejection and unchanged verified counts", async () => {
  const { rejectedTranscodeEpisode } = await import("../../src/automation/episode-submit-trace.js");
  const attempt = { requestedAt: "", path: "", httpStatus: 200, code: 50009, message: "《早七点的乡镇顺风车-第50集》转码失败，请检查视频源是否异常" };
  const trace = { cid: "sample", saved: 56, total: 81, detailCounts: "29/81", attempts: [attempt] };
  assert.equal(rejectedTranscodeEpisode(trace, 29), 50);
  for (const change of [
    { detailCounts: undefined }, { detailCounts: "30/81" }, { detailCounts: "29/82" },
    { detailCountsChanged: true }, { detailCheckError: "timeout" }, { attempts: [attempt, attempt] },
    { attempts: [{ ...attempt, code: 123 }] }, { attempts: [{ ...attempt, httpStatus: 503 }] },
    ...["第29集转码失败", "第57集转码失败", "第50集重复", "第50集、第51集转码失败"].map(message => ({ attempts: [{ ...attempt, message }] })),
  ]) assert.equal(rejectedTranscodeEpisode({ ...trace, ...change }, 29), undefined);
});
