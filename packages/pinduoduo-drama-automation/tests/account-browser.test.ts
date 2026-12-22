import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { acquirePinduoduoAccountBrowser, closeIdlePinduoduoBrowsers } from "../src/app/browser-session.js";

test("same account shares Chrome across concurrent workflows and releases independently", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pdd-browser-share-"));
  const options = { config: { browser: { headless: true } } };
  const acquire = (name: string) => acquirePinduoduoAccountBrowser(path.join(dir, name), options);
  const leases: Awaited<ReturnType<typeof acquire>>[] = [];
  try {
    const [repair, upload, other] = await Promise.all([acquire("a"), acquire("a"), acquire("b")]);
    leases.push(repair, upload, other);
    assert.equal(repair.context, upload.context);
    assert.notEqual(repair.context, other.context);
    const url = "https://example.test/";
    await repair.context.addCookies([{ name: "session-test", value: "account-a", url, expires: Date.now() / 1000 + 3600 }]);
    assert.equal((await upload.context.cookies(url))[0]?.value, "account-a");
    assert.equal((await other.context.cookies(url)).length, 0);
    const tab = await upload.context.newPage();
    await repair.release();
    assert.equal(tab.isClosed(), false);
    const another = await acquire("a");
    leases.push(another);
    assert.equal(another.context, upload.context);
    await upload.release();
    await another.release();
    assert.equal(tab.isClosed(), true);
    const reopened = await acquire("a");
    leases.push(reopened);
    assert.equal((await reopened.context.cookies(url))[0]?.value, "account-a");
  } finally {
    await Promise.all(leases.map(lease => lease.release()));
    await rm(dir, { recursive: true, force: true });
  }
});

test("service keep-alive retains the same pages until an explicit idle-browser release", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pdd-browser-keepalive-"));
  const options = { config: { browser: { headless: true } } };
  try {
    const first = await acquirePinduoduoAccountBrowser(dir, options, -1);
    const page = await first.context.newPage();
    await first.release();
    assert.equal(page.isClosed(), false);
    const second = await acquirePinduoduoAccountBrowser(dir, options, -1);
    assert.equal(second.context, first.context);
    await closeIdlePinduoduoBrowsers();
    assert.equal(page.isClosed(), false, "an active lease must remain open");
    await second.release();
    await closeIdlePinduoduoBrowsers();
    assert.equal(page.isClosed(), true);
  } finally { await closeIdlePinduoduoBrowsers(); await rm(dir, { recursive: true, force: true }); }
});
