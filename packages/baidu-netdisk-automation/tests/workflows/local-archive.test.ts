import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import os from "node:os";
import { mkdtemp, rm, writeFile, readFile, readdir, mkdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import {
  extractLocalEpisodes,
  LocalArchiveRequired,
  submitArchive,
} from "../../src/workflows/local-archive.js";

// Two stored RAR4 entries folder/1.mp4 and folder/2.mp4 containing "one" and "two".
const rar = Buffer.from(
  "UmFyIRoHAM+QcwAADQAAAAAAAAAvKXQAgCwAAwAAAAMAAAAC8YZsegAAIVAUMAwAIAAAAGZvbGRlci8xLm1wNG9uZfUXdACALAADAAAAAwAAAAJmisoRAAAhUBQwDAAgAAAAZm9sZGVyLzIubXA0dHdvBLB7AAAHAA==",
  "base64",
);
const supported = process.platform === "win32" || process.platform === "darwin";
test(
  "cloud fallback downloads the original RAR, verifies episodes and reuses a complete download",
  { skip: !supported },
  async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "baidu-rar-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const targetName = "白鹤娶妻.rar";
    const failure = new LocalArchiveRequired(
      { targetName, fsId: 42, savedPath: "/DramaBridge云解压/123/" + targetName, size: rar.length },
      { name: "白鹤娶妻", pwd: "", link: "" },
    );
    let downloads = 0;
    for (let i = 0; i < 2; i++) {
      const task = await submitArchive(
        failure,
        { downloadDir: dir, localArchiveTimeoutMs: 10000 },
        async (_, job) => {
          downloads++;
          assert.equal(job.isDirectory, false);
          await writeFile(path.join(job.downloadRoot!, job.targetName), rar);
          return { submitted: true };
        },
        async () => {
          throw Error("unexpected pause");
        },
      );
      const result = await task.finishLocalArchive!();
      assert.equal(result.inferredEpisodeCount, 2);
      assert.equal(await readFile(path.join(result.localPath!, "1.mp4"), "utf8"), "one");
      assert.equal(await readFile(path.join(result.localPath!, "2.mp4"), "utf8"), "two");
    }
    assert.equal(downloads, 1);
  },
);
test(
  "ZIP extracts binary video only, rejects missing and duplicate episodes and bad data",
  { skip: !supported },
  async (t) => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "baidu-zip-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "剧.zip");
    const video = Buffer.alloc(1024 * 1024 + 5, 0xfa);
    await mkdir(path.join(dir, "正片"));
    await writeFile(path.join(dir, "正片", "第1集.mp4"), video);
    await writeFile(path.join(dir, "正片", "skip.exe"), "ignore");
    const zip = () => execFileSync("tar", ["--format", "zip", "-cf", file, "正片"], { cwd: dir });
    zip();
    const result = await extractLocalEpisodes(file, dir, 1);
    assert.deepEqual(await readdir(result.localPath), ["1.mp4"]);
    assert.deepEqual(await readFile(path.join(result.localPath, "1.mp4")), video);
    const seven = path.join(dir, "剧.7z");
    execFileSync("tar", ["--format", "7zip", "-cf", seven, "正片"], { cwd: dir });
    const unpacked = await extractLocalEpisodes(seven, dir, 1);
    assert.deepEqual(await readFile(path.join(unpacked.localPath, "1.mp4")), video);
    await assert.rejects(extractLocalEpisodes(file, dir, 2), /缺集/);
    await writeFile(path.join(dir, "正片", "1.mp4"), "other");
    zip();
    await assert.rejects(extractLocalEpisodes(file, dir), /重复/);
    await writeFile(file, "broken");
    await assert.rejects(extractLocalEpisodes(file, dir));
  },
);

test("failed transfers stop immediately and cancellation pauses only the original package", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "baidu-stop-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const original = new LocalArchiveRequired(
    { targetName: "剧.rar", fsId: 1, savedPath: "/DramaBridge云解压/key/剧.rar", size: 500 },
    { name: "剧", pwd: "", link: "" },
  );
  const stop = new AbortController();
  const controls: string[] = [];
  const task = await submitArchive(
    original,
    { downloadDir: dir, localArchiveTimeoutMs: 10000, signal: stop.signal },
    async () => ({ submitted: true }),
    async ({ targetName, action }) => {
      controls.push(action + targetName);
      throw Error("paused");
    },
    async () => ({ found: true, status: "5", completed: false, tasks: [] }),
  );
  await assert.rejects(task.finishLocalArchive!(), /原包下载失败/);
  assert.deepEqual(controls, []);
  stop.abort();
  await assert.rejects(task.finishLocalArchive!(), { name: "AbortError" });
  assert.deepEqual(controls, ["pause剧.rar"]);
});
