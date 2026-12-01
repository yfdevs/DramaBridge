import assert from "node:assert/strict";
import test from "node:test";
import type { TableSnapshot } from "@dramabridge/feishu";
import { indexPinduoduoSource, matchPinduoduoSource, PinduoduoSourceTable, validatePinduoduoSourceUrl, PINDUODUO_FULL_SOURCE_URL, type PinduoduoSourceCache } from "../../electron/platforms/pinduoduo-drama/source-table";
import { PINDUODUO_DEFAULT_SOURCE_TABLE_URL } from "../../src/platforms/pinduoduo-drama/defaults";
import { createPinduoduoFullSources } from "../../electron/platforms/pinduoduo-drama/source-table";

test("fixed full sources cover both sheets, prefer progress and persist both caches", async () => {
  const saved = new Map<string, PinduoduoSourceCache>();
  const reads: string[] = [];
  const tables = { read: async (_url: string, title: string, options?: { sheetId?: string; columns?: string[] }) => {
    reads.push(options?.sheetId ?? "");
    if (options?.sheetId === "QeuDEm") {
      assert.equal(title, "拼多多进度表-11月启用");
      assert.deepEqual(options.columns, ["剧名", "全集链接"]);
      return fullSheet([["同名剧", "https://pan.baidu.com/s/progress"]]);
    }
    assert.equal(options?.sheetId, "5d5b78");
    assert.equal(title, "拼多多-新剧");
    assert.deepEqual(options?.columns, ["剧名", "网盘（原链接）"]);
    return sheet([["", "新剧", "https://pan.baidu.com/s/new", ""], ["", "同名剧", "https://pan.baidu.com/s/other", ""]]);
  } };
  const cache = { ttlMs: 3 * 86_400_000, load: (key: string) => saved.get(key), save: (value: PinduoduoSourceCache) => { saved.set(value.key, value); } };
  const source = createPinduoduoFullSources(tables, cache);
  assert.equal((await source.read()).size, 2);
  assert.equal((await source.resolve("同名剧")).shareText, "https://pan.baidu.com/s/progress");
  assert.equal((await source.resolve("新剧")).shareText, "https://pan.baidu.com/s/new");
  assert.equal(saved.size, 2);
  const restarted = createPinduoduoFullSources(tables, cache);
  await restarted.read();
  assert.equal(reads.length, 2);
  await restarted.read(true);
  assert.equal(reads.length, 4, "explicit refresh updates both sheets");
  const local = createPinduoduoFullSources({read: async () => { throw new Error("offline"); }}, cache,
    () => ({key:"local",at:1,entries:[["本地剧",[{number:1,shareText:"https://pan.baidu.com/s/local"}]]]}));
  assert.equal((await local.resolve("本地剧")).shareText, "https://pan.baidu.com/s/local");
});

function sheet(rows: string[][]): TableSnapshot {
  return { spreadsheet: "source", sheet: { sheet_id: "5d5b78", title: "拼多多-新剧", grid_properties: { row_count: 10, column_count: 4 } },
    headers: ["原剧名", "剧名", "网盘（原链接）", "网盘（拼多多）"], rows: rows.map((values, i) => ({ number: i + 2, values })) };
}

function fullSheet(rows: string[][]): TableSnapshot {
  return { ...sheet(rows), headers: ["剧名", "全集链接"],
    sheet: { ...sheet([]).sheet, sheet_id: "QeuDEm", title: "全集资源" } };
}

test("full source cache survives restart, coalesces all titles and refreshes after seven days without serving expired links on errors", async t => {
  let now = 1000, reads = 0, denied = false;
  t.mock.method(Date, "now", () => now);
  let saved: PinduoduoSourceCache | undefined;
  const ttlMs = 7 * 86_400_000;
  const cache = { ttlMs, load: () => saved, save: (value: PinduoduoSourceCache) => { saved = structuredClone(value); } };
  const tables = { read: async () => {
    reads++;
    if (denied) throw new Error("403");
    return fullSheet([["剧一", "https://pan.baidu.com/s/one"], ["剧二", "https://pan.baidu.com/s/two"]]);
  } };
  const create = () => new PinduoduoSourceTable(tables, PINDUODUO_FULL_SOURCE_URL, "全集链接", "QeuDEm", cache);
  const initial = create();
  await Promise.all([initial.resolve("剧一"), initial.resolve("剧二")]);
  const restarted = create();
  await Promise.all([restarted.resolve("剧一"), restarted.resolve("剧二")]);
  assert.equal(reads, 1);
  now += ttlMs;
  await Promise.all([restarted.resolve("剧一"), restarted.resolve("剧二")]);
  assert.equal(reads, 2);
  now += ttlMs; denied = true;
  await assert.rejects(restarted.resolve("剧一"), /403/);
  denied = false;
  await restarted.resolve("剧一");
  assert.equal(reads, 4);
  await assert.rejects(restarted.resolve("不存在"), /未找到/);
  assert.equal(reads, 4, "missing titles must not trigger another whole-sheet read");
});

test("configured source uses its own sheet and columns, with explicit refresh even within the cache lifetime", async () => {
  let reads = 0;
  const source = new PinduoduoSourceTable({ read: async (url, title, options) => {
    reads++;
    assert.match(url, /custom/);
    assert.equal(title, "我的全集表");
    assert.deepEqual(options?.columns, ["短剧名称", "百度全集"]);
    return { ...fullSheet([]), headers: ["短剧名称", "百度全集"], rows: [{ number: 2, values: ["测试剧", `https://pan.baidu.com/s/full${reads}`] }] };
  } }, "https://tenant.feishu.cn/sheets/custom", "百度全集", undefined, undefined, "短剧名称", "我的全集表");
  assert.match((await source.resolve("测试剧")).shareText, /full1/);
  assert.match((await source.resolve("测试剧")).shareText, /full1/);
  await source.read(true);
  assert.match((await source.resolve("测试剧")).shareText, /full2/);
  assert.equal(reads, 2);
});

test("prefers QeuDEm and does not read the old table when both contain the title", async () => {
  const source = new PinduoduoSourceTable({ read: async (_url, _title, options) => {
    assert.equal(options?.sheetId, "QeuDEm", "old table must stay lazy when primary matches");
    return fullSheet([["同名剧", "https://pan.baidu.com/s/preferred"]]);
  } }, PINDUODUO_DEFAULT_SOURCE_TABLE_URL);
  const result = await source.resolve("同名剧");
  assert.equal(result.shareText, "https://pan.baidu.com/s/preferred");
  assert.match(result.sourceUrl!, /QeuDEm/);
});

test("loads fallback lazily, coalesces requests and indexes 100000 titles", async () => {
  let primary = 0, fallback = 0;
  const source = new PinduoduoSourceTable({ read: async (_url, _title, options) => {
    if (!options?.sheetId) { fallback++; return sheet([["", "原表剧", "https://pan.baidu.com/s/original", "https://pan.baidu.com/s/unused"]]); }
    primary++;
    assert.deepEqual(options.columns, ["剧名", "全集链接"]);
    assert.equal(options.sheetId, "QeuDEm");
    return fullSheet(Array.from({ length: 100000 }, (_, i) => [`剧${i}`, `https://pan.baidu.com/s/full${i}`]));
  } }, PINDUODUO_DEFAULT_SOURCE_TABLE_URL);
  const results = await Promise.all(Array.from({ length: 100 }, () => source.resolve("剧99999")));
  assert.ok(results.every(row => row.shareText.endsWith("full99999") && row.sourceUrl?.includes("QeuDEm")));
  assert.equal(primary, 1);
  assert.equal(fallback, 0);
  assert.match((await source.resolve("原表剧")).shareText, /original/);
  assert.equal(fallback, 1);
});

test("primary rejects conflicting, empty and invalid full links", async () => {
  for (const links of [[""], ["https://example.com/x"], ["https://pan.baidu.com/s/a", "https://pan.baidu.com/s/b"]]) {
    const source = new PinduoduoSourceTable({ read: async (_url, _title, options) => options?.sheetId
      ? fullSheet(links.map(link => ["剧", link])) : sheet([]) }, PINDUODUO_DEFAULT_SOURCE_TABLE_URL);
    await assert.rejects(source.resolve("剧"), /全集链接/);
  }
});
test("pins the configured sheet and matches the renamed title's original link", async () => {
  const source = new PinduoduoSourceTable({ read: async (_url, _title, options) => options?.sheetId ? fullSheet([]) : sheet([["旧名", "新名", "分享：https://pan.baidu.com/s/full 提取码: 5678", "https://pan.baidu.com/s/unused"]]) }, PINDUODUO_DEFAULT_SOURCE_TABLE_URL);
  assert.equal((await source.resolve("新名")).shareText, "分享：https://pan.baidu.com/s/full 提取码: 5678");
  await assert.rejects(source.resolve("旧名"), /未找到/);
  await assert.rejects(source.resolve("新"), /未找到/);
});
test("fails closed for empty, invalid, ambiguous and wrong-sheet source data", async () => {
  assert.throws(() => matchPinduoduoSource(indexPinduoduoSource(sheet([["", "剧", "", "unused"]])), "剧"), /为空/);
  assert.throws(() => matchPinduoduoSource(indexPinduoduoSource(sheet([["", "剧", "https://example.com/not-baidu", ""]])), "剧"), /不是有效/);
  assert.throws(() => matchPinduoduoSource(indexPinduoduoSource(sheet([["", "剧", "https://pan.baidu.com/s/one", ""], ["", "剧", "https://pan.baidu.com/s/two", ""]])), "剧"), /同名记录/);
  const source = new PinduoduoSourceTable({ read: async () => ({ ...sheet([]), sheet: { ...sheet([]).sheet, sheet_id: "other" } }) }, PINDUODUO_DEFAULT_SOURCE_TABLE_URL);
  await assert.rejects(source.read(), /sheet.*不一致/);
  assert.throws(() => validatePinduoduoSourceUrl("https://example.com/wiki/test"), /请填写/);
});
test("coalesces concurrent read-only requests and propagates permission failures", async () => {
  let calls = 0;
  const source = new PinduoduoSourceTable({ read: async (_url, _title, options) => { calls++; return options?.sheetId ? fullSheet([["剧", "https://pan.baidu.com/s/full"]]) : sheet([]); } }, PINDUODUO_DEFAULT_SOURCE_TABLE_URL);
  await Promise.all([source.resolve("剧"), source.resolve("剧"), source.read()]);
  assert.equal(calls, 2);
  const denied = new PinduoduoSourceTable({ read: async () => { throw new Error("403 可读权限不足"); } }, PINDUODUO_DEFAULT_SOURCE_TABLE_URL);
  await assert.rejects(denied.resolve("剧"), /可读权限不足/);
});
