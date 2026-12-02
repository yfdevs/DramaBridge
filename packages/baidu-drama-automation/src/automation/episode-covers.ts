import type { Page } from "playwright";
import { assertBaiduCoverUploadReceipt, uploadCoverSlot } from "./form-controls.js";

const cardSelector = 'div[class*="-selfVideo"]';
const orientations = [
  { name: "竖版", selector: 'div[class*="-verticalCover"]', fileKey: "portrait" },
  { name: "横版", selector: 'div[class*="-horizontalCover"]', fileKey: "landscape" },
] as const;

// Video upload completion does not imply that Baidu has finished generating both covers.
export async function ensureBaiduEpisodeCovers(
  page: Page,
  expectedCount: number,
  files: { portrait: string; landscape: string },
  options: { automaticWaitMs?: number; onRepair?: (message: string) => void } = {},
) {
  const cards = page.locator(cardSelector).filter({ has: page.locator('div[class*="-num"]') });
  if (await cards.count() !== expectedCount || expectedCount < 1) {
    throw new Error(`BAIDU_DRAMA_EPISODE_COVER_COUNT_MISMATCH: expected=${expectedCount} actual=${await cards.count()}`);
  }
  const missingCovers = () => cards.evaluateAll((elements) => elements.flatMap((card, index) => {
    return ["vertical", "horizontal"].flatMap((orientation) => {
      const cover = card.querySelector(`[class*="-${orientation}Cover"]`);
      const background = cover ? getComputedStyle(cover).backgroundImage : "";
      return /url\(["']?\s*(?:https?:|blob:|data:image\/)/i.test(background)
        ? [] : [{ index, orientation }];
    });
  }));
  const deadline = Date.now() + (options.automaticWaitMs ?? 30_000);
  while ((await missingCovers()).length && Date.now() < deadline) {
    await page.waitForTimeout(500);
  }
  for (let index = 0; index < expectedCount; index += 1) {
    for (const orientation of orientations) {
      const slot = cards.nth(index).locator(orientation.selector).first();
      // Missing slots indicate a changed page, not an upload success.
      await slot.waitFor({ state: "attached", timeout: 10_000 });
      const file = files[orientation.fileKey];
      const ready = await slot.evaluate((element) =>
        /url\(["']?\s*(?:https?:|blob:|data:image\/)/i.test(getComputedStyle(element).backgroundImage));
      if (!ready) {
        options.onRepair?.(`补齐第${index + 1}集${orientation.name}封面`);
        await uploadCoverSlot(page, slot, file, { label: `第${index + 1}集${orientation.name}` });
      }
      await assertBaiduCoverUploadReceipt(page, { slot, file });
    }
  }
  const missing = await missingCovers();
  if (await cards.count() !== expectedCount || missing.length) {
    throw new Error(`BAIDU_DRAMA_EPISODE_COVERS_NOT_READY: ${JSON.stringify(missing)}`);
  }
}
