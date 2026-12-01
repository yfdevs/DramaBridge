import assert from "node:assert/strict";
import test from "node:test";
import { preparePinduoduoSourceImport } from "../../electron/platforms/pinduoduo-drama/source-import";
import { PinduoduoSourceTable } from "../../electron/platforms/pinduoduo-drama/source-table";

test("imports both Feishu CSV formats, preserves quoted share text and records conflicts", async () => {
  const result = await preparePinduoduoSourceImport([
    { name: "进度表.csv", text: '\uFEFF简介,剧名,全集链接,其他\r\n"简介,含逗号",剧一,"通过网盘分享的文件：剧一\nhttps://pan.baidu.com/s/one 提取码: abcd",\r\n,无链接,,\r\n,同名剧,https://pan.baidu.com/s/a,\r\n' },
    { name: "新剧.csv", text: '剧名,网盘（原链接）,网盘（拼多多）\n剧二,https://pan.baidu.com/s/two,https://pan.baidu.com/s/wrong\n同名剧,https://pan.baidu.com/s/b,' },
  ]);
  assert.equal(result.count, 3);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.conflicts, ["同名剧"]);
  assert.match(new Map(result.snapshot.entries).get("剧一")![0]!.shareText, /\none 提取码|\nhttps:.*提取码: abcd/);
  const table = new PinduoduoSourceTable({ read: async () => { throw new Error("must not fetch Feishu for local titles"); } },
    "https://a.feishu.cn/sheets/test", undefined, undefined, undefined, undefined, undefined, false, () => result.snapshot);
  assert.equal((await table.resolve(" 剧二 ")).shareText, "https://pan.baidu.com/s/two");
  await assert.rejects(table.resolve("同名剧"), /同名记录/);
  const corrected = await preparePinduoduoSourceImport([{ name: "修正.csv", text: "剧名,全集链接\n同名剧,https://pan.baidu.com/s/correct" }], result.snapshot);
  assert.equal(corrected.total, 3);
  assert.deepEqual(corrected.conflicts, []);
  await assert.rejects(preparePinduoduoSourceImport([{ name: "错误.csv", text: "剧名,拼多多链接\n剧一,https://pan.baidu.com/s/wrong" }]), /需要唯一/);
  await assert.rejects(preparePinduoduoSourceImport([{ name: "空.csv", text: "剧名,全集链接\n无链接," }]), /没有有效/);
});
