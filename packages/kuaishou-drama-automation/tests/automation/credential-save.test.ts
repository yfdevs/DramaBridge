import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
