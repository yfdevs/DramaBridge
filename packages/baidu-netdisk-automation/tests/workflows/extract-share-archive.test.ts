import assert from "node:assert/strict";
import test from "node:test";
import { extractBaiduShareArchive } from "../../src/workflows/extract-share-archive.js";

function fixture() {
  const directories = new Map<string, Array<{ path: string; fs_id: number; server_filename: string; isdir: number }>>();
  let submissions = 0;
  let output = "";
  let taskError = 0;
  let nextId = 1;
  function add(parent: string, name: string, isdir = 1) {
    const children = directories.get(parent) ?? [];
    const existing = children.find(entry => entry.server_filename === name);
    if (existing) return existing;
    const file = { path: parent.replace(/\/$/, "") + "/" + name, fs_id: nextId++, server_filename: name, isdir };
    directories.set(parent, [...children, file]);
    return file;
  }
  const run = () => extractBaiduShareArchive({ fs_id: 123, size: 456 }, {
    shareId: "9", name: "剧.zip", token: "test",
    create: async (dir, name) => add(dir, name), list: async dir => directories.get(dir) ?? [],
    transfer: async (_source, dir) => ({ item: add(dir, "剧.zip", 0) }),
    request: async (url, init) => {
      if (url.startsWith("/api/zipfile/copy?")) {
        submissions++;
        output = (init!.body as URLSearchParams).get("topath")!;
        add(output, "1.mp4", 0); // Partial output can exist even on failure.
        return { errno: 0, taskid: 7 };
      }
      return { errno: "0", status: "success", task_errno: taskError };
    },
    wait: async () => {},
  });
  return { run, setError: (code: number) => { taskError = code; }, count: () => submissions };
}

test("only a successful extraction is reusable, including archives with loose root files", async () => {
  const f = fixture();
  f.setError(31180);
  await assert.rejects(f.run(), /解压密码/);
  f.setError(0);
  const root = await f.run();
  assert.equal(root.server_filename, "剧");
  assert.equal((await f.run()).path, root.path);
  assert.equal(f.count(), 2);
});
