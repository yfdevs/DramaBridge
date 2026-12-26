import assert from "node:assert/strict";
import test from "node:test";
import { appendFile, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileSnapshotReader } from "../src/shared/file-snapshot.js";

test("journal snapshots reuse unchanged data and isolate callers without hiding append, rewrite, replacement or deletion", async t => {
  const root = await mkdtemp(join(tmpdir(), "pdd-snapshot-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "history.jsonl");
  let parses = 0;
  const read = fileSnapshotReader(text => {
    parses++;
    return new Map(text.trim().split("\n").filter(Boolean).map(line => {
      const value = JSON.parse(line) as { id: string; value: number };
      return [value.id, value] as const;
    }));
  });
  await writeFile(file, '{"id":"a","value":1}\n');
  const [first, second] = await Promise.all([read(file), read(file)]);
  first.get("a")!.value = 99;
  second.clear();
  assert.equal((await read(file)).get("a")!.value, 1);
  assert.equal(parses, 1);
  await appendFile(file, '{"id":"a","value":2}\n');
  assert.equal((await read(file)).get("a")!.value, 2);
  await writeFile(file, '{"id":"a","value":3}\n');
  assert.equal((await read(file)).get("a")!.value, 3);
  await writeFile(file, '{"id":"a","value":4}\n');
  assert.equal((await read(file)).get("a")!.value, 4);
  const replacement = join(root, "replacement");
  await writeFile(replacement, '{"id":"b","value":5}\n');
  await rename(replacement, file);
  assert.equal((await read(file)).get("a"), undefined);
  assert.equal((await read(file)).get("b")!.value, 5);
  await writeFile(file, "corrupt\n");
  await assert.rejects(read(file));
  await writeFile(file, '{"id":"c","value":6}\n');
  assert.equal((await read(file)).get("c")!.value, 6);
  await rm(file);
  assert.equal((await read(file)).size, 0);
});

test("a concurrent write during parsing cannot be cached as the current journal", async t => {
  const root = await mkdtemp(join(tmpdir(), "pdd-snapshot-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "history.jsonl");
  await writeFile(file, "first");
  let release!: () => void;
  let started!: () => void;
  const parsing = new Promise<void>(resolve => { started = resolve; });
  const hold = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const read = fileSnapshotReader(async text => {
    if (++calls === 1) { started(); await hold; }
    return text;
  });
  const initial = read(file);
  await parsing;
  await appendFile(file, "-second");
  release();
  assert.equal(await initial, "first");
  assert.equal(await read(file), "first-second");
  assert.equal(calls, 2);
});
