import assert from "node:assert/strict";
import test from "node:test";
import type { Locator, Page } from "playwright";
import { readWeiboUploadTooltip } from "../../src/automation/episode-upload.js";

for (const nested of [false, true]) {
  test(`waits for the upload error's own delayed tooltip ID (${nested ? "inner image" : "trigger"})`, async () => {
    let ready = false;
    let disposed = false;
    let left = false;
    let visible = false;
    const attribute = () => ready ? "error-tooltip" : null;
    const node = {
      getAttribute: () => nested ? null : attribute(),
      querySelector: () => nested ? { getAttribute: attribute } : null,
    };
    const handle = { dispose: async () => { disposed = true; } };
    const trigger = {
      elementHandle: async () => handle,
      dispatchEvent: async (event: string) => { if (event === "mouseleave") left = true; },
      getAttribute: node.getAttribute,
      locator: () => ({ first: () => ({ getAttribute: attribute }) }),
    } as unknown as Locator;
    const page = {
      waitForFunction: async (predicate: (node: unknown) => boolean, actual: unknown) => {
        assert.equal(actual, handle);
        assert.equal(predicate(node), false);
        await new Promise<void>(resolve => setImmediate(() => { ready = true; resolve(); }));
        assert.equal(predicate(node), true);
      },
      locator: (selector: string) => {
        assert.equal(selector, '[id="error-tooltip"]', "must not read other open filename/select poppers");
        return {
          waitFor: async () => { visible = true; },
          innerText: async () => { assert.ok(visible); return "视频清晰度不符合要求（当前720p），要求≥1080p"; },
        };
      },
    } as unknown as Page;
    assert.match(await readWeiboUploadTooltip(page, trigger), /720p/);
    assert.equal(left, true);
    assert.equal(disposed, true);
  });
}

test("closing the page during a tooltip read preserves the original failure", async () => {
  let disposed = false;
  const trigger = {
    elementHandle: async () => ({ dispose: async () => { disposed = true; } }),
    dispatchEvent: async (name: string) => { if (name === "mouseleave") throw Error("closed during cleanup"); },
  } as unknown as Locator;
  const page = { waitForFunction: async () => { throw Error("original read failure"); } } as unknown as Page;
  await assert.rejects(readWeiboUploadTooltip(page, trigger), /original read failure/);
  assert.equal(disposed, true);
});
