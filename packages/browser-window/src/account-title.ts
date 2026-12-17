import type { Disposable, Page } from "playwright";

const scripts = new WeakMap<Page, Promise<Disposable>>();

// Runs only in the login tab. Instance-level title scripts must not fight
// another observer or relabel the account's existing task pages.
function installAccountTitle(label: string) {
  if (window.top !== window || !(document instanceof HTMLDocument)) return;
  const key = Symbol.for("dramabridge.loginTitle");
  const target = document as Document & { [key]?: { label: string; apply: () => void } };
  const current = target[key];
  if (current) {
    current.label = label;
    current.apply();
    return;
  }
  const title = Object.getOwnPropertyDescriptor(Document.prototype, "title");
  if (!title?.set || Object.getOwnPropertyDescriptor(document, "title")) return;
  // Object methods stay self-contained when the TS loader serializes this
  // function into the page (named arrow functions can reference build helpers).
  const handlers = {
    label,
    apply(this: void) {
      if (document.head && document.head.querySelector("title")?.textContent !== handlers.label) {
        title!.set!.call(document, handlers.label);
      }
    },
    watch(this: void) {
      handlers.apply();
      if (document.head) new MutationObserver(handlers.apply).observe(document.head, {
        childList: true, characterData: true, subtree: true,
      });
    },
  };
  target[key] = handlers;
  Object.defineProperty(document, "title", {
    configurable: true, get() { return title.get?.call(document); }, set: handlers.apply,
  });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", handlers.watch, { once: true });
    handlers.apply();
  } else handlers.watch();
}

export async function labelLoginTab(page: Page, label: string) {
  // Replace the script for future navigations and the label on the live page.
  // Serialize rapid renames so a slow previous update cannot win.
  const previous = scripts.get(page);
  const next = (async () => {
    const old = await previous?.catch(() => undefined);
    await old?.dispose();
    const script = await page.addInitScript(installAccountTitle, label);
    await page.evaluate(installAccountTitle, label).catch(() => undefined);
    return script;
  })();
  scripts.set(page, next);
  await next;
}
