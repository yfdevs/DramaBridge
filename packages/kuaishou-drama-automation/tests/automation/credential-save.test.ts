import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { BrowserContext } from "playwright";
import { persistKuaishouCredentials } from "../../src/automation/shared-browser.js";

test("background credential saves use live pages without creating storage-state tabs", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kuaishou-credentials-"));
  try {
    const file = path.join(directory, "state.json");
    const loginOrigin = { origin: "https://login.example.com", localStorage: [{ name: "login", value: "saved" }] };
    await writeFile(file, JSON.stringify({ cookies: [], origins: [loginOrigin] }));
    const context = {
      storageState: () => { throw new Error("must not create temporary tabs"); },
      cookies: async () => [],
      pages: () => [{ isClosed: () => false, url: () => "https://app.example.com", evaluate: async () => ({
        origin: "https://app.example.com", localStorage: [{ name: "session", value: "current" }],
      }) }],
    } as unknown as BrowserContext;
    await persistKuaishouCredentials(context, file);
    const state = JSON.parse(await readFile(file, "utf8"));
    assert.deepEqual(state.origins, [loginOrigin, { origin: "https://app.example.com", localStorage: [{ name: "session", value: "current" }] }]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("concurrent saves back up a damaged snapshot once and resume saving live state", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kuaishou-save-recovery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cookie = {
    name: "login", value: "current", domain: "app.example.com", path: "/",
    expires: -1, httpOnly: true, secure: true, sameSite: "Lax",
  };
  const context = { cookies: async () => [cookie], pages: () => [] } as unknown as BrowserContext;
  for (const [index, broken] of [
    "", '{"cookies":[', "\0\0", '{"cookies":{},"origins":[]}',
    '{"cookies":[],"origins":[{"origin":"https://app.example.com","localStorage":null}]}',
  ].entries()) {
    const filename = index + ".json";
    const file = path.join(directory, filename);
    await writeFile(file, broken);
    const warnings: string[] = [];
    const save = () => persistKuaishouCredentials(context, file, message => warnings.push(message));
    await Promise.all([save(), save()]);
    assert.equal(warnings.length, 1);
    const backups = (await readdir(directory)).filter(name => name.startsWith(filename + ".") && name.endsWith(".bak"));
    assert.equal(backups.length, 1);
    assert.equal(await readFile(path.join(directory, backups[0]), "utf8"), broken);
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { cookies: [cookie], origins: [] });
  }
});

test("a UTF-8 BOM does not invalidate an older snapshot or drop extra origin data", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kuaishou-save-bom-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "storage-state.json");
  const state = { cookies: [], origins: [{ origin: "https://login.example.com", localStorage: [], indexedDB: [] }] };
  await writeFile(file, "\uFEFF" + JSON.stringify(state));
  const context = { cookies: async () => [], pages: () => [] } as unknown as BrowserContext;
  await persistKuaishouCredentials(context, file);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), state);
  assert.deepEqual(await readdir(directory), ["storage-state.json"]);
});

test("a read error leaves the original path untouched", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "kuaishou-save-io-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, "storage-state.json");
  await mkdir(file);
  await assert.rejects(persistKuaishouCredentials({} as BrowserContext, file), /无法读取快手登录文件/);
  assert.deepEqual(await readdir(directory), ["storage-state.json"]);
  assert.deepEqual(await readdir(file), []);
});
