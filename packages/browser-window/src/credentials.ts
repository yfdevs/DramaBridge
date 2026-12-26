import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { BrowserContext, Cookie } from "playwright";
import { z } from "zod";

const writes = new Map<string, Promise<void>>();

// Keep additional Playwright fields such as partitionKey and IndexedDB data.
const credentialSnapshot = z.object({
  cookies: z.array(z.looseObject({
    name: z.string(), value: z.string(), domain: z.string(), path: z.string(),
    expires: z.number(), httpOnly: z.boolean(), secure: z.boolean(),
    sameSite: z.enum(["Strict", "Lax", "None"]),
  })),
  origins: z.array(z.looseObject({
    origin: z.string(),
    localStorage: z.array(z.object({ name: z.string(), value: z.string() })),
  })),
});

async function readCredentialSnapshot(file: string, onWarning?: (message: string) => void, label = "账号", recover = true) {
  let stored: string;
  try {
    stored = await readFile(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new Error(`无法读取${label}登录文件 ${path.basename(file)}（${code}），请检查账号目录权限和文件占用情况。`, { cause: error });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(stored.replace(/^\uFEFF/, ""));
  } catch (error) {
    // SyntaxError messages can contain parts of the credentials.
    if (!(error instanceof SyntaxError)) throw error;
  }
  const snapshot = credentialSnapshot.safeParse(parsed);
  if (snapshot.success) return { data: snapshot.data, stored };

  if (!recover) return undefined;
  const backup = `${file}.corrupt-${randomUUID()}.bak`;
  try {
    await rename(file, backup);
  } catch (error) {
    throw new Error(`${label}登录文件 ${path.basename(file)} 已损坏，无法备份。请检查账号目录权限和文件占用情况。`, { cause: error });
  }
  onWarning?.(`${label}登录文件已损坏，原文件已备份为 ${path.basename(backup)}。将继续使用浏览器的登录状态，如提示登录请重新登录。`);
  return undefined;
}

/** Credentials are runtime artifacts, written atomically and serially per account. */
async function writeSnapshot(file: string, collect: () => Promise<string | undefined>) {
  const previous = writes.get(file) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    const json = await collect();
    if (json === undefined) return;
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, json, { mode: 0o600 });
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
  });
  writes.set(file, next);
  try { await next; } finally { if (writes.get(file) === next) writes.delete(file); }
}

/** A background read must never overwrite a newer login or a sign-out. */
export async function refreshSavedCookies(
  file: string,
  probe: (state: Awaited<ReturnType<BrowserContext["storageState"]>>) => Promise<Cookie[]>,
  current: () => boolean,
) {
  await writes.get(file)?.catch(() => undefined);
  const snapshot = await readCredentialSnapshot(file, undefined, "采集账号", false);
  if (!snapshot?.data.cookies.length || !current()) return false;
  const cookies = await probe(snapshot.data);
  if (!cookies.length || !current()) return false;
  let accepted = false;
  await writeSnapshot(file, async () => {
    if (await readFile(file, "utf8") !== snapshot.stored || !current()) return undefined;
    accepted = true;
    if (JSON.stringify(cookies) === JSON.stringify(snapshot.data.cookies)) return undefined;
    return JSON.stringify({ ...snapshot.data, cookies });
  });
  return accepted;
}

/** Existing instance checkpoints can capture all Playwright origins. */
export function saveInstanceCredentials(context: BrowserContext, file: string) {
  return writeSnapshot(file, async () => JSON.stringify(await context.storageState()));
}

export function saveAccountCredentials(
  context: BrowserContext, file: string, onWarning?: (message: string) => void, label?: string,
) {
  return writeSnapshot(file, async () => {
    // storageState opens a visible temporary tab for every previously visited
    // origin without a live page (including login redirects). Never use it in
    // the background saver. The persistent profile already retains IndexedDB.
    const previousState = await readCredentialSnapshot(file, onWarning, label);
    const origins = new Map((previousState?.data.origins ?? []).map(origin => [origin.origin, origin]));
    for (const page of context.pages()) {
      if (page.isClosed() || !/^https?:/.test(page.url())) continue;
      const storage = await page.evaluate(() => ({
        origin: location.origin,
        localStorage: Object.keys(localStorage).map(name => ({ name, value: localStorage.getItem(name)! })),
      })).catch(() => undefined);
      // A navigation can destroy the execution context; keep the last snapshot.
      if (storage) origins.set(storage.origin, { ...origins.get(storage.origin), ...storage });
    }
    const state = { cookies: await context.cookies(), origins: [...origins.values()] };
    const json = JSON.stringify(state);
    return json === previousState?.stored ? undefined : json;
  });
}

/** A saved profile owns its local storage. Never inject old values on every navigation after a logout. */
export async function restoreAccountCredentials(
  context: BrowserContext, file: string, onWarning?: (message: string) => void, newProfile = false,
) {
  await writes.get(file)?.catch(() => undefined);
  const snapshot = (await readCredentialSnapshot(file, onWarning))?.data;
  if (!snapshot) return;
  const current = await context.cookies();
  if (newProfile && !current.length) {
    // Migrate older accounts which have only a Playwright snapshot.
    await context.setStorageState(snapshot);
    return;
  }
  const identity = (cookie: { name: string; domain: string; path: string; partitionKey?: unknown }) =>
    JSON.stringify([cookie.domain, cookie.path, cookie.name, cookie.partitionKey]);
  const present = new Set(current.map(identity));
  // Persistent cookies already live on disk. Only session cookies can be
  // discarded by Chromium on exit without the user signing out.
  const missing = snapshot.cookies.filter(cookie => cookie.expires < 0 && !present.has(identity(cookie)));
  if (missing.length) await context.addCookies(missing);
}
