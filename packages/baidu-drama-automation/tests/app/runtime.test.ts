import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { attachLocalMaterialRelease, findLocalEpisodeVideos, isNonRetryableBaiduNetdiskResourceError } from "@dramabridge/media-assets";
import { withBaiduEpisodeDirectoryRecovery } from "../../src/shared/resources.js";
import { normalizeClaimedBaiduDramaTask } from "../../src/api/task.js";
import assert from "node:assert/strict";
import test from "node:test";

import {
  isBaiduCoverSlotNotReadyError,
  isBaiduDropdownOptionNotFoundError,
  isBaiduInformationConfirmNotClosedError,
  isBaiduDailyPublishLimitError,
  nextBaiduTaskClaimResumeAt,
} from "../../src/app/runtime.js";

test("pauses Baidu task claims when the daily publish allowance is zero", () => {
  assert.equal(
    isBaiduDailyPublishLimitError(
      new Error(
        "BAIDU_DRAMA_FORM_ERROR: 提交短剧审核: 今日还可发布0篇内容，您当前提交的内容篇数过多",
      ),
    ),
    true,
  );
  assert.equal(
    isBaiduDailyPublishLimitError(
      new Error("BAIDU_DRAMA_FORM_ERROR: 提交短剧审核: 剧情分类不能为空"),
    ),
    false,
  );
});

test("resumes Baidu task claims at 1 AM on the next local day", () => {
  const now = new Date(2026, 9, 14, 0, 30, 0);
  assert.equal(nextBaiduTaskClaimResumeAt(now), new Date(2026, 9, 15, 1, 0, 0).getTime());
});

test("retries only when the Baidu information confirmation dialog stays open", () => {
  assert.equal(
    isBaiduInformationConfirmNotClosedError(
      new Error("BAIDU_DRAMA_INFORMATION_CONFIRM_NOT_CLOSED"),
    ),
    true,
  );
  assert.equal(
    isBaiduInformationConfirmNotClosedError(
      new Error("BAIDU_DRAMA_TYPE_CHANGE_CONFIRM_NOT_CLOSED"),
    ),
    false,
  );
});

test("retries the whole Baidu form when a dropdown option did not load", () => {
  assert.equal(
    isBaiduDropdownOptionNotFoundError(
      new Error("BAIDU_DRAMA_DROPDOWN_OPTION_NOT_FOUND: 男频"),
    ),
    true,
  );
  assert.equal(
    isBaiduDropdownOptionNotFoundError(
      new Error("BAIDU_DRAMA_FORM_ERROR: 剧情分类不能为空"),
    ),
    false,
  );
});

test("retries the whole Baidu form only when a cover slot was not retained", () => {
  assert.equal(
    isBaiduCoverSlotNotReadyError(
      new Error("BAIDU_DRAMA_COVER_SLOT_NOT_READY: slot=3:4"),
    ),
    true,
  );
  assert.equal(
    isBaiduCoverSlotNotReadyError(
      new Error("BAIDU_DRAMA_COVER_SLOT_LOST: slot=16:9"),
    ),
    true,
  );
  assert.equal(
    isBaiduCoverSlotNotReadyError(
      new Error("BAIDU_DRAMA_COVER_UPLOAD_REJECTED: 图片尺寸不符"),
    ),
    false,
  );
});

test("restores a missing drama directory from the listed task link before continuing", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "baidu-missing-series-"));
  const title = "让你摘菜，没让你当家去";
  const shareText = "https://pan.baidu.com/s/fixture";
  const task = normalizeClaimedBaiduDramaTask({
    workerId: "test", accountTaskId: 3070, originalTitle: title, attemptCount: 1,
    payloadJson: { title, summary: "简介", episodeCount: 1, audienceType: "男频", secondaryCategory: "都市",
      updateStatus: "已完结", producers: ["制片"], screenwriters: ["编剧"], productionOrganization: "制作公司",
      actors: [{ name: "甲", roleName: "甲" }, { name: "乙", roleName: "乙" }], productionCost: { amountWan: 1 } },
  }, { listedTask: { id: 3070, accountId: "a", rpaPayloadJson: JSON.stringify({ baiduPlaylet: { baiduPanResourceLink: shareText } }) } });
  let downloads = 0;
  let releases = 0;
  const read = () => findLocalEpisodeVideos({ localEpisodeVideoRoot: root, resourceName: title });
  try {
    await assert.rejects(read, error => !isNonRetryableBaiduNetdiskResourceError(error));
    const options = { localEpisodeVideoRoot: root, ensureBaiduNetdiskResource: async (request: { shareText: string; resourceName: string }) => {
      downloads++;
      assert.equal(request.shareText, shareText);
      assert.equal(request.resourceName, title);
      await mkdir(path.join(root, title));
      await writeFile(path.join(root, title, "第1集.mp4"), "video");
      return attachLocalMaterialRelease({}, () => { releases++; });
    } };
    assert.equal((await withBaiduEpisodeDirectoryRecovery(task, options, read))[0]?.index, 1);
    await withBaiduEpisodeDirectoryRecovery(task, options, read);
    assert.equal(downloads, 1);
    assert.equal(releases, 1);
    await assert.rejects(withBaiduEpisodeDirectoryRecovery(task, options, async () => {
      throw new Error("[local-video-invalid] 存在重复集数: 1");
    }), /重复集数/);
    assert.equal(downloads, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
