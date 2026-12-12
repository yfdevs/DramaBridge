import type { Page } from "playwright";

export type WechatMiniProgramPortalAccount = { id: string; name: string; current: boolean };
const dialog = ".switch_account_dialog";

async function openAccounts(page: Page): Promise<void> {
  if (await page.locator(dialog).isVisible()) return;
  await page.locator(".account_info .menu_box_other_item").hover({ timeout: 15_000 });
  await page.locator('.menu_box_account_info_item[title="切换账号"]').click({ timeout: 10_000 });
  await page.locator(dialog).waitFor({ state: "visible", timeout: 15_000 });
}

export async function readMiniProgramPortalAccounts(page: Page): Promise<WechatMiniProgramPortalAccount[]> {
  await openAccounts(page);
  try {
    await page.locator(`${dialog} .account_item .current_login`).waitFor({ state: "visible", timeout: 15_000 });
    const accounts = await page.locator(`${dialog} .account_item`).evaluateAll(rows => rows.map(row => ({
      id: row.querySelector(".account_email")?.textContent?.trim() ?? "",
      name: row.querySelector(".account_name")?.textContent?.trim() ?? "",
      current: Boolean(row.querySelector(".current_login")),
    })));
    if (!accounts.length || accounts.some(a => !a.id || !a.name) || new Set(accounts.map(a => a.id)).size !== accounts.length
      || accounts.filter(a => a.current).length !== 1) {
      throw new Error("无法确认可切换的小程序账号，请刷新登录后重试");
    }
    return accounts;
  } finally {
    await page.locator(`${dialog} .switch_account_panel_header img`).click({ timeout: 5_000 }).catch(() => undefined);
  }
}

export async function selectMiniProgramPortalAccount(page: Page, id: string): Promise<WechatMiniProgramPortalAccount[]> {
  const accounts = await readMiniProgramPortalAccounts(page);
  const target = accounts.find(a => a.id === id);
  if (!target) throw new Error("任务指定的小程序不在当前登录账号的切换列表中，请重新选择小程序");
  if (target.current) return accounts;
  await openAccounts(page);
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const row = page.locator(`${dialog} .account_item`).filter({
    has: page.locator(".account_email").filter({ hasText: new RegExp(`^\\s*${escaped}\\s*$`) }),
  });
  const previousToken = new URL(page.url()).searchParams.get("token");
  await row.click({ timeout: 15_000 });
  await page.waitForURL(url => Boolean(url.searchParams.get("token")) && url.searchParams.get("token") !== previousToken, { timeout: 30_000 });
  await page.waitForFunction(name => document.querySelector(".account_info .menu_box_other_item_info")?.textContent?.trim() === name,
    target.name, { timeout: 30_000 });
  // The switch rotates the portal token. Read the new document's account list
  // instead of trusting a click or a same-name header alone.
  const selected = await readMiniProgramPortalAccounts(page);
  if (!selected.some(a => a.id === id && a.current)) throw new Error("小程序切换未成功，已停止上传以免传错账号");
  return selected;
}
