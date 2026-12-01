import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PinduoduoSourceCacheRepository } from "../../electron/storage/pinduoduo-drama/source-cache";
import { matchPinduoduoSource, type PinduoduoSourceCache } from "../../electron/platforms/pinduoduo-drama/source-table";

const snapshot: PinduoduoSourceCache = { key: "sheet-one", at: 1000, entries: [
  ["剧一", [{ number: 2, shareText: "https://pan.baidu.com/s/one 提取码: abcd" }]],
  ["同名剧", [{ number: 3, shareText: "https://pan.baidu.com/s/a" }, { number: 4, shareText: "https://pan.baidu.com/s/b" }]],
] };

test("SQLite source cache survives reopen and preserves extraction codes, duplicate rows and source isolation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "pinduoduo-source-cache-"));
  const file = path.join(root, "cache.sqlite");
  let database = new Database(file);
  try {
    let repository = new PinduoduoSourceCacheRepository(database);
    repository.save(snapshot);
    repository.save({ key: "sheet-two", at: 2000, entries: [] });
    database.close(); database = new Database(file);
    repository = new PinduoduoSourceCacheRepository(database);
    assert.deepEqual(repository.load(snapshot.key), snapshot);
    assert.deepEqual(repository.load("sheet-two"), { key: "sheet-two", at: 2000, entries: [] });
    assert.equal(repository.load("other"), undefined);
    assert.throws(() => matchPinduoduoSource(new Map(repository.load(snapshot.key)!.entries), "同名剧"), /同名记录/);
    assert.throws(() => repository.save({ ...snapshot, at: 3000, entries: [["重复行", [{ number: 2, shareText: "a" }, { number: 2, shareText: "b" }]]] }));
    assert.deepEqual(repository.load(snapshot.key), snapshot, "a failed refresh must roll back the entire snapshot");
  } finally {
    database.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("pinduoduo-source-cache-"));
    await rm(root, { recursive: true, force: true });
  }
});
