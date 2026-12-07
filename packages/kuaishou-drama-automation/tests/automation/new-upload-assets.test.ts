import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { uploadNewKuaishouFile } from "../../src/automation/new-form-controls.js";

test("new upload materializes bundled JPEG data URLs before passing them to the browser", async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(new URL("../../../../.cache/playwright-browsers", import.meta.url));
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ headless: true, channel: "chromium" });
  const directory = await mkdtemp(path.join(tmpdir(), "kuaishou-bundled-upload-"));
  try {
    const page = await browser.newPage();
    const filenames: string[] = [];
    for (const name of ["授权推广.jpg", "短剧制作协议.jpg"]) {
      const contents = await readFile(fileURLToPath(new URL(`../../src/assets/${name}`, import.meta.url)));
      const reference = `data:image/jpeg;base64,${contents.toString("base64")}`;
      assert.ok(reference.length > 260);
      await page.setContent(`<div id="field"><input type="file"><div id="result"></div></div><script>
        document.querySelector('input').onchange = event => {
          document.querySelector('#result').className = event.target.files.length ? 'ant-upload-list-item-done' : '';
        };
      </script>`);
      await uploadNewKuaishouFile(page, page.locator("#field"), reference, { assetDownloadDir: directory });
      const selected = await page.locator("input").evaluate(input => ({ name: input.files![0]!.name, size: input.files![0]!.size }));
      assert.equal(selected.size, contents.length);
      assert.match(selected.name, /^new-upload-[a-f0-9]{24}\.jpg$/);
      assert.deepEqual(await readFile(path.join(directory, selected.name)), contents);
      filenames.push(selected.name);
    }
    assert.notEqual(filenames[0], filenames[1], "different fixed materials must not overwrite each other");
  } finally { await browser.close(); await rm(directory, { recursive: true, force: true }); }
});
