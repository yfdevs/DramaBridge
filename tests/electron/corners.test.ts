import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { chromium } from "playwright";

const assets = path.resolve("dist/assets");
const css = (await Promise.all((await readdir(assets)).filter(file => file.endsWith(".css"))
  .map(file => readFile(path.join(assets, file), "utf8")))).join("\n");

for (const fallback of [false, true]) test(`global corners preserve controls, circles, partial edges and outlines (${fallback ? "fallback" : "native"})`, async t => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`<div id="surface" class="rounded-xl" style="width:300px;height:200px">
    <button id="button" data-slot="button" class="rounded-md">Button</button>
    <input id="input" class="rounded-md">
    <div id="pill" class="rounded-full" style="width:100px;height:24px"></div>
    <div id="circle" class="rounded-full" style="width:24px;height:24px"></div>
    <div id="partial" class="rounded-b-xl" style="height:60px"></div>
  </div>
  <div id="workspace" class="app-workspace" style="width:400px;height:200px"></div>
  <div id="applied" class="db-state-paper"></div>`);
  const support = await page.evaluate(() => CSS.supports("corner-shape", "superellipse(2)"));
  assert.ok(support, "run in the shared Chromium that supports native corner-shape");
  const styles = fallback ? css.replaceAll("@supports (corner-shape:superellipse(2))", "@supports (corner-shape:unsupported-corner)") : css;
  if (fallback) assert.notEqual(styles, css);
  await page.addStyleTag({ content: styles });
  for (const dark of [false, true]) {
    await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), dark);
    const measured = await page.evaluate(() => Object.fromEntries(
      ["surface", "button", "input", "pill", "circle", "partial", "workspace", "outline", "applied"].map(id => {
        const style = getComputedStyle(document.getElementById(id === "outline" ? "workspace" : id)!, id === "outline" ? "::before" : null);
        return [id, { shape: style.getPropertyValue("corner-shape"), tl: parseFloat(style.borderTopLeftRadius),
          tr: parseFloat(style.borderTopRightRadius), bl: parseFloat(style.borderBottomLeftRadius) }];
      }),
    ));
    const scale = fallback ? 1 : 1.84;
    assert.ok(Math.abs(measured.surface.tl - 14 * scale) < 0.05);
    assert.ok([fallback ? "round" : "superellipse(2)", fallback ? "superellipse(1)" : "squircle"].includes(measured.surface.shape));
    for (const control of [measured.button, measured.input]) {
      assert.ok(["round", "superellipse(1)"].includes(control.shape));
      assert.equal(control.tl, 7);
    }
    for (const circular of [measured.pill, measured.circle])
      assert.ok(["round", "superellipse(1)"].includes(circular.shape));
    assert.equal(measured.partial.tl, 0);
    assert.ok(Math.abs(measured.partial.bl - 14 * scale) < 0.05);
    assert.equal(measured.workspace.tr, 0);
    assert.ok(Math.abs(measured.workspace.tl - 14 * scale) < 0.05);
    assert.deepEqual(measured.outline, measured.workspace);
    assert.ok(Math.abs(measured.applied.tl - 14 * scale) < 0.05, "@apply uses the global compensation too");
  }
});
