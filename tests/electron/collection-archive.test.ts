import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { archiveReport, pruneReports } from "../../electron/platforms/shared/collection-archive";
import { CollectionBackend } from "../../electron/platforms/shared/collection-backend";
import { createCollectionQueue } from "../../electron/platforms/shared/collection-queue";
import { runCollectionBatch } from "../../src/platforms/shared/collection-batch";

test("archive each attempted POST before sending, including rejected and retried writes, never credentials", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "collection-archive-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let calls = 0;
  const backend = new CollectionBackend("https://example.test", "admin", "secret", async (url, init) => {
    if (String(url).endsWith("/auth/login")) return Response.json({ data: { tokenName: "X-Session", tokenValue: "private-token" } });
    calls++;
    const key = new Headers(init?.headers).get("Idempotency-Key");
    const files = await readdir(dir);
    assert.equal(files.length, calls * 2);
    const file = files.find(name => name.endsWith(key + "-" + calls + ".json"))!;
    assert.equal(await readFile(path.join(dir, file), "utf8"), init?.body);
    const curl = await readFile(path.join(dir, file.replace(".json", ".curl.txt")), "utf8");
    assert.ok(curl.includes("@" + file) && curl.includes(String(url)) && curl.includes("Idempotency-Key: " + key));
    assert.match(curl, /X-Session: <TOKEN>/);
    assert.doesNotMatch(curl, /secret|private-token/);
    if (calls === 1) return Response.json({ code: 401 });
    throw Error("timeout");
  }, report => archiveReport(dir, report));
  await assert.rejects(backend.request("/qq/collection/dramas", { accountId: "../001", dramas: ["示例"] }), /timeout/);
  assert.equal(calls, 2);
  const files = await readdir(dir);
  const timestamps = files.map(file => Number(file.split("-")[1]));
  await writeFile(path.join(dir, "manual.json"), "{}");
  const threeDays = 72 * 3600_000;
  await pruneReports(dir, Math.min(...timestamps) + threeDays);
  assert.equal((await readdir(dir)).length, 5);
  await pruneReports(dir, Math.max(...timestamps) + threeDays + 1);
  assert.deepEqual(await readdir(dir), ["manual.json"]);
});

test("concurrent batches share a global limit and a failed job frees its slot", async () => {
  let active = 0, peak = 0, finished = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    const enqueue = createCollectionQueue();
    let local = 0, localPeak = 0;
    const job = async (id: number) => {
      localPeak = Math.max(localPeak, ++local);
      peak = Math.max(peak, ++active);
      await delay(10);
      active--;
      local--;
      finished++;
      if (!id) throw Error("failed");
    };
    const work = (id: number) => enqueue(() => job(id)).catch(error => assert.match(error.message, /failed/));
    await Promise.all([runCollectionBatch([0, 1, 2, 3, 4], work), work(5)]);
    assert.equal(localPeak, 3);
  }));
  assert.equal(peak, 6);
  assert.equal(finished, 18);
});
