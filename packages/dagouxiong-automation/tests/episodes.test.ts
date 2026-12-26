import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { eraseFirstFour, findVideos, withSeriesCuts } from "../src/episodes.js";

test("recording starts while background cuts are pending and completion waits for both", async () => {
  const messages: string[] = [];
  let release!: () => void;
  const background = new Promise<void>(resolve => { release = resolve; });
  const output = await withSeriesCuts(async (_dir, _files, _seconds, _count, _progress, report) => {
    report("切片完成 1/10");
    return { outputs: ["1", "2", "3", "4"], background };
  }, message => messages.push(message), async ({ split, progress }) => {
    const result = await split("folder", [], 61, 4, progress);
    assert.equal(result.outputs.length, 4);
    progress("擦除字幕");
    setImmediate(release);
    return "recording";
  });
  assert.equal(output, "recording");
  assert.ok(messages.includes("擦除字幕 · 后台切片完成 1/10"));
  assert.ok(messages.includes("录屏已保存 · 后台切片完成 1/10"));
});

test("a failed later cut does not cancel recording or report a false success", async () => {
  let recorded = false;
  await assert.rejects(withSeriesCuts(async () => ({
    outputs: ["1", "2", "3", "4"], background: Promise.reject(new Error("第 8 集损坏")),
  }), () => {}, async ({ split, progress }) => {
    await split("folder", [], 61, 4, progress);
    recorded = true;
    return "recording";
  }), /录屏已保存到 recording\n后台切片失败.*第 8 集损坏/);
  assert.ok(recorded);
});

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), "studio-episodes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "剧集");
  await mkdir(folder);
  for (const name of ["10.mp4", "2.mov", "第1集.mp4", "3.mkv", "4.mp4", "预告.mp4"])
    await writeFile(path.join(folder, name), "source");
  const options = {
    root, runtimeRoot: "test", progress: () => {},
    split: async (dir: string, episodes: { index: number }[], seconds: number, count: number) => {
      assert.equal(dir, folder);
      assert.equal(seconds, 61);
      assert.deepEqual(episodes.map(e => e.index), [1, 2, 3, 4, 10]);
      assert.equal(count, 4);
      return { outputs: [1, 2, 3, 4].map(i => path.join(dir, "split-61s", "第" + i + "集.mp4")) };
    },
    matchEpisode: (name: string) => Number(name.match(/^(\d+)\.mp4$/)?.[1]),
  };
  return { options, folder };
}

test("only the current four clean episodes reach the studio, even on a second run", async (t) => {
  const { options, folder } = await fixture(t);
  const messages: string[] = [];
  const fractions: number[] = [];
  options.progress = (message?: string, fraction?: number) => {
    if (message) messages.push(message);
    if (fraction !== undefined) fractions.push(fraction);
  };
  for (const subdir of ["erased", "erased-2"]) {
    const output = await eraseFirstFour(options, async (videos, config) => {
      assert.deepEqual(videos.map(v => path.basename(v)), ["第1集.mp4", "第2集.mp4", "第3集.mp4", "第4集.mp4"]);
      assert.ok(videos.every(v => path.dirname(v) === path.join(folder, "split-61s")));
      assert.equal(config?.includeClean, true);
      config?.onProgress?.({ index: 0, frames: 500, total: 2000, fps: 3, device: "cpu" });
      return Promise.all(videos.map(async (input, i) => {
        const output = path.join(config!.outputDir!, (i + 1) + ".mp4");
        await writeFile(output, "processed");
        return { input, output, status: "completed" as const, frames: 8, repairedFrames: i };
      }));
    });
    assert.equal(output, path.join(folder, subdir));
    assert.ok(messages.some(message => message.includes("第 1/4 段 · 25% · CPU · 3.0 帧/秒")));
    assert.equal(fractions.at(-1), 0.25 / 4);
    assert.equal((await readdir(output)).length, 4);
    assert.equal(await findVideos(folder), folder);
    await assert.rejects(findVideos(output), /原始剧集/);
  }
});

test("pausing after the first cuts prevents erasure and drains the background cuts", async t => {
  const { options } = await fixture(t);
  const controller = new AbortController();
  const { signal } = controller;
  const release = Promise.withResolvers<void>();
  let stopped = false;
  const result = withSeriesCuts(async (dir, files, seconds, count, _progress, report) => ({
    ...await options.split(dir, files, seconds, count),
    background: release.promise.then(() => report("切片完成 1/2")).finally(() => { stopped = true; }),
  }), () => {}, async ({ split }) => {
    return eraseFirstFour({
      ...options, signal,
      split: async (...args) => {
        const cuts = await split(...args);
        controller.abort();
        release.resolve();
        return cuts;
      },
    }, async () => assert.fail("should not erase after pause"));
  }, undefined, signal);
  await assert.rejects(result, { name: "AbortError" });
  assert.equal(stopped, true);
});

test("short timeline cannot start erasure", async (t) => {
  const { options } = await fixture(t);
  await assert.rejects(eraseFirstFour({
    ...options, split: async () => ({ outputs: ["a", "b", "c"] }),
  }, async () => assert.fail("should not erase")), /未获得四段/);
});

test("unsuccessful processing blocks studio startup", async (t) => {
  const { options } = await fixture(t);
  await assert.rejects(eraseFirstFour(options, async ([input]) =>
    [{ input, status: "failed", error: "模型异常" }]), /模型异常/);
});
