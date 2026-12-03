import assert from "node:assert/strict";
import test from "node:test";
import { waitForDownload } from "./download-wait";

test("stopping one caller releases it while the other receives the shared download", async () => {
  const stop = new AbortController();
  let finish!: (value: string) => void;
  const download = new Promise<string>(resolve => { finish = resolve; });
  const first = waitForDownload(download, stop.signal);
  const second = waitForDownload(download);
  stop.abort(new Error("service stopped"));
  await assert.rejects(first, /service stopped/);
  finish("complete");
  assert.equal(await second, "complete");
});
