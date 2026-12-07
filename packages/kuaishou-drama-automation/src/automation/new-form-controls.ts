import type { Locator, Page } from "playwright";
import { maximizeNewKuaishouDramaCrop } from "./new-image-crop.js";
import { resolveUploadAssetFile } from "./upload/remote-assets.js";
import type { KuaishouDramaRuntimeOptions } from "../shared/types.js";
import { createHash } from "node:crypto";

export async function selectNewKuaishouOption(page: Page, id: string, values: string | string[]) {
  const input = page.locator(`[id="${id}"]`);
  const select = page.locator(".ant-select").filter({ has: input });
  const expected = [...new Set(Array.isArray(values) ? values : [values])];
  const selected = (await select.locator(".ant-select-selection-item").allTextContents()).map(text => text.trim());
  if (expected.every(value => selected.includes(value))) return;
  if (await input.isDisabled()) throw new Error(`KUAISHOU_NEW_SELECT_DISABLED: ${id}`);
  await select.locator(".ant-select-selector").click();
  const listId = await input.getAttribute("aria-controls") ?? await input.getAttribute("aria-owns");
  const dropdown = listId
    ? page.locator(".ant-select-dropdown:visible").filter({ has: page.locator(`[id="${listId}"]`) })
    : page.locator(".ant-select-dropdown:visible").last();
  for (const value of expected.filter(value => !selected.includes(value))) {
    const option = dropdown.locator(".ant-select-item-option")
      .filter({ hasText: new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) });
    await option.first().click();
  }
  await input.press("Escape");
  await dropdown.waitFor({ state: "hidden", timeout: 5_000 });
  await page.waitForFunction(({ id, expected }) => {
    const control = document.getElementById(id)?.closest(".ant-select");
    const selected = Array.from(control?.querySelectorAll(".ant-select-selection-item") ?? []).map(item => item.getAttribute("title") ?? item.textContent?.trim());
    return expected.every(value => selected.includes(value));
  }, { id, expected }, { timeout: 5_000 }).catch(async () => {
    const actual = await select.locator(".ant-select-selection-item").allTextContents();
    throw new Error(`KUAISHOU_NEW_SELECT_NOT_PERSISTED: ${id}; expected=${expected.join(",")}; actual=${actual.join(",")}`);
  });
}

export async function selectNewKuaishouRadio(page: Page, id: string, value: string) {
  const group = page.locator(`[id="${id}"]`);
  const radio = group.locator("label").filter({ hasText: new RegExp(`^(?:${value}){1,2}$`) });
  // Ant Design renders the label text twice for its animated button labels.
  const target = await radio.count() ? radio.first() : group.locator("label").filter({ hasText: value }).first();
  await target.click();
  if (!await target.locator('input[type="radio"]').isChecked()) {
    throw new Error(`KUAISHOU_NEW_RADIO_NOT_SELECTED: ${id}=${value}`);
  }
}

export async function fillNewKuaishouDate(page: Page, id: string, value: string) {
  const input = page.locator(`[id="${id}"]`);
  await input.click();
  const panel = page.locator(".ant-picker-dropdown:visible");
  await panel.waitFor({ state: "visible" });
  if (value.length !== 4) await panel.locator(".ant-picker-year-btn").click();
  const year = Number(value.slice(0, 4));
  const yearCell = panel.locator(`td[title="${year}"]`).filter({ has: page.locator(".ant-picker-cell-inner") });
  for (let attempts = 0; !await yearCell.count(); attempts++) {
    if (attempts >= 25) throw new Error(`KUAISHOU_NEW_DATE_YEAR_UNREACHABLE: ${value}`);
    const years = (await panel.locator("td[title]").evaluateAll(cells => cells.map(cell => Number(cell.getAttribute("title"))))).filter(Number.isFinite);
    if (!years.length) throw new Error("KUAISHOU_NEW_DATE_YEAR_PANEL_MISSING");
    await panel.locator(year < Math.min(...years) ? ".ant-picker-header-super-prev-btn" : ".ant-picker-header-super-next-btn").click();
  }
  await yearCell.locator(".ant-picker-cell-inner").click();
  if (value.length !== 4) {
    await panel.locator(".ant-picker-month-btn").click();
    await panel.locator(`td[title="${value.slice(0, 7)}"] .ant-picker-cell-inner`).click();
    await panel.locator(`td[title="${value}"] .ant-picker-cell-inner`).click();
  }
  await panel.waitFor({ state: "hidden" });
  if (await input.inputValue() !== value) throw new Error(`KUAISHOU_NEW_DATE_NOT_SELECTED: ${id}`);
}

export async function confirmNewKuaishouCrop(page: Page) {
  const dialog = page.locator(".ant-modal:visible").filter({ hasText: /裁剪/ });
  await dialog.waitFor({ state: "visible", timeout: 15_000 });
  await maximizeNewKuaishouDramaCrop(page, dialog);
  await dialog.getByRole("button", { name: /确\s*定|确\s*认|保\s*存|完\s*成/ }).last().click();
  await dialog.waitFor({ state: "hidden", timeout: 30_000 });
}

export async function uploadNewKuaishouFile(page: Page, container: Locator, reference: string, options: KuaishouDramaRuntimeOptions, crop = false) {
  const key = createHash("sha256").update(reference).digest("hex").slice(0, 24);
  const file = await resolveUploadAssetFile(reference, options, `new-upload-${key}`, "upload material");
  const input = container.locator('input[type="file"]').first();
  await input.setInputFiles([]);
  await input.setInputFiles(file);
  if (crop) await confirmNewKuaishouCrop(page);
  await container.locator(".ant-upload-list-item-done").first().waitFor({ state: "attached", timeout: 60_000 });
  if (await container.locator(".ant-upload-list-item-error").count()) throw new Error("KUAISHOU_NEW_FILE_UPLOAD_FAILED");
}

export function newKuaishouField(page: Page, label: string) {
  return page.locator(".ant-form-item").filter({ has: page.locator(".ant-form-item-label label").filter({ hasText: label }) }).last();
}
