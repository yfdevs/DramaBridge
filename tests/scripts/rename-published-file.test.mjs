import assert from "node:assert/strict";
import test from "node:test";
import { renamePublishedFile } from "../../scripts/rename-published-file.mjs";

test("Windows replacement retries transient locks without removing the visible file", async () => {
  const calls = [];
  const delays = [];
  await renamePublishedFile("temporary", "latest.yml", {
    platform: "win32",
    renameFile: async (...args) => {
      calls.push(args);
      if (calls.length <= 3) throw Object.assign(new Error("locked"), { code: ["EPERM", "EACCES", "EBUSY"][calls.length - 1] });
    },
    wait: async delay => { delays.push(delay); },
  });
  assert.deepEqual(calls, Array(4).fill(["temporary", "latest.yml"]));
  assert.deepEqual(delays, [100, 200, 400]);
});

test("persistent Windows locks stop after a bounded retry period and retain the original error", async () => {
  const error = Object.assign(new Error("still locked"), { code: "EPERM" });
  let attempts = 0;
  const delays = [];
  await assert.rejects(renamePublishedFile("temporary", "latest.yml", {
    platform: "win32",
    renameFile: async () => { attempts++; throw error; },
    wait: async delay => { delays.push(delay); },
  }), actual => actual === error);
  assert.equal(attempts, 10);
  assert.equal(delays.reduce((sum, delay) => sum + delay, 0), 6500);
});

test("unrelated errors and other platforms fail immediately", async () => {
  for (const [platform, code] of [["win32", "ENOENT"], ["linux", "EPERM"]]) {
    const error = Object.assign(new Error(code), { code });
    await assert.rejects(renamePublishedFile("temporary", "latest.yml", {
      platform,
      renameFile: async () => { throw error; },
      wait: async () => { assert.fail("must not retry"); },
    }), actual => actual === error);
  }
});
