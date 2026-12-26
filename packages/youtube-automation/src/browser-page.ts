import type { Page } from "playwright";

/** Only close the exact automation tab whose work has finished. */
export async function closeCompletedPage(page: Page, warn?: (message: string) => void) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (page.isClosed()) return;
    try {
      await page.close({ runBeforeUnload: false });
      return;
    } catch {
      // A close error must not turn a confirmed upload into a failed task.
      if (page.isClosed()) return;
    }
  }
  warn?.("已完成的 YouTube 自动化标签页未能关闭，请手动关闭该页");
}
