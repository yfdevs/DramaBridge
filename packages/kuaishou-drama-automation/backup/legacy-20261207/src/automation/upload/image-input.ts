import type { Locator, Page } from "playwright";

/** Browsers suppress change when the same file is selected after a cancelled crop. */
export async function setKuaishouImageInput(input: Locator, filePath: string) {
  await input.evaluate((element) => {
    (element as HTMLInputElement).value = "";
  });
  await input.setInputFiles(filePath, { timeout: 60_000 });
}

export async function describeKuaishouImageInput(page: Page, labelText: string) {
  return page.evaluate(async (targetLabel) => {
    const label = [...document.querySelectorAll("label.ks-form-item__label")]
      .find((element) => element.textContent?.replace(/\s+/g, " ").trim().startsWith(targetLabel));
    const input = label?.closest(".ks-form-item")?.querySelector<HTMLInputElement>('input[type="file"]');
    const file = input?.files?.[0];
    const readable = !file ? "no file selected" : await new Promise<string>((resolve) => {
      const reader = new FileReader();
      const timer = setTimeout(() => { resolve("file read timed out"); reader.abort(); }, 3000);
      reader.onload = () => { clearTimeout(timer); resolve("readable"); };
      reader.onerror = () => { clearTimeout(timer); resolve(reader.error?.name ?? "file read failed"); };
      try { reader.readAsArrayBuffer(file.slice(0, 1)); }
      catch (error) { clearTimeout(timer); resolve(error instanceof Error ? error.name : "file read failed"); }
    });
    return {
      inputFound: Boolean(input),
      file: file ? { name: file.name, type: file.type, size: file.size } : null,
      readable,
      dialogs: [...document.querySelectorAll<HTMLElement>('dialog,[role="dialog"],.ks-dialog')]
        .filter((dialog) => dialog.getBoundingClientRect().width > 0 && dialog.getBoundingClientRect().height > 0)
        .map((dialog) => (dialog.getAttribute("aria-label") || dialog.querySelector('.ks-dialog__title')?.textContent || "").replace(/\s+/g, " ").trim()).slice(0, 8),
    };
  }, labelText);
}
