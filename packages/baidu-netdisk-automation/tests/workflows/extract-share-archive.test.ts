import assert from "node:assert/strict";
import test from "node:test";
import { extractBaiduShareArchive } from "../../src/workflows/extract-share-archive.js";

function fixture() {
  const directories = new Map<string, Array<{ path: string; fs_id: number; server_filename: string; isdir: number }>>();
  let submissions = 0;
  let output = "";
  let taskError = 0;
  let archiveEntries = ["1.mp4"];
  let listingError = 0;
  let selected: string[] = [];
  const offsets: number[] = [];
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
      if (url.startsWith("/api/zipfile/list?")) {
        const params = new URL(url, "https://pan.baidu.com").searchParams;
        assert.equal(params.get("subpath"), "/");
        const start = Number(params.get("start"));
        offsets.push(start);
        return { errno: listingError, list: archiveEntries.slice(start, start + Number(params.get("limit"))).map(file_name => ({ file_name })) };
      }
      if (url.startsWith("/api/zipfile/copy?")) {
        selected = JSON.parse((init!.body as URLSearchParams).get("subpath")!);
        // Reproduce the failed request: Baidu rejects an empty selection.
        if (!selected.length) return { errno: 131 };
        submissions++;
        output = (init!.body as URLSearchParams).get("topath")!;
        add(output, "1.mp4", 0); // Partial output can exist even on failure.
        return { errno: 0, taskid: 7 };
      }
      return { errno: "0", status: "success", task_errno: taskError };
    },
    wait: async () => {},
  });
  return { run, setError: (code: number) => { taskError = code; }, count: () => submissions,
    setEntries: (names: string[]) => { archiveEntries = names; },
    setListingError: (code: number) => { listingError = code; },
    selected: () => selected, offsets };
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

test("lists all root entries before submitting a nonempty extraction selection", async () => {
  const f = fixture();
  const names = Array.from({ length: 101 }, (_, i) => `上架资料 ${i}.txt`);
  names[0] = '/目录/';
  f.setEntries(names);
  await f.run();
  assert.deepEqual(f.offsets, [0, 100]);
  assert.deepEqual(f.selected(), names.map(name => '/' + name.replace(/^\/+/, '')));
  assert.equal(f.count(), 1);
});

test("empty or unreadable archives never submit an extraction or publish a reusable result", async () => {
  const f = fixture();
  f.setEntries([]);
  await assert.rejects(f.run(), /压缩包内容为空/);
  f.setListingError(31180);
  await assert.rejects(f.run(), /解压密码/);
  assert.equal(f.count(), 0);
  f.setListingError(0);
  f.setEntries(['资料.txt']);
  await f.run();
  assert.equal(f.count(), 1);
});
