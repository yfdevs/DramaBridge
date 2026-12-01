import assert from "node:assert/strict";
import test from "node:test";
import { openWebUrl } from "../../electron/core/open-web-url";

const url = "http://192.168.1.10:3011/";
test("working default browser does not launch a fallback", async () => {
  await openWebUrl(url, { platform: "win32", openExternal: async address => { assert.equal(address, url); }, browsers: async () => { throw new Error("Unexpected fallback"); } });
});
test("Windows association error tries installed browsers then bundled Chromium with the same LAN URL", async () => {
  const attempts: string[] = [];
  await openWebUrl(url, {
    platform: "win32", openExternal: async () => { throw new Error("没有应用程序与此操作的指定文件有关联.(0x483)"); },
    browsers: async () => [{ executable: "missing-edge" }, { executable: "broken-chrome" }, { executable: "bundled-chromium", args: ["--user-data-dir=profile with spaces"] }],
    exists: path => path !== "missing-edge",
    launch: async (browser, address) => { assert.equal(address, url); attempts.push(browser.executable); if (browser.executable === "broken-chrome") throw new Error("Launch failed"); assert.deepEqual(browser.args, ["--user-data-dir=profile with spaces"]); },
  });
  assert.deepEqual(attempts, ["broken-chrome", "bundled-chromium"]);
});
test("no usable browser returns a recoverable error with the address", async () => {
  await assert.rejects(openWebUrl(url, { platform: "win32", openExternal: async () => { throw new Error("0x483"); }, browsers: async () => [], exists: () => false }), /192\.168\.1\.10:3011/);
});
