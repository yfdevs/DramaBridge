import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { waitForDownload } from "../../electron/platforms/baidu-netdisk/download-wait";
import { RuntimeController } from "../../electron/platforms/shared/runtime-controller";

test("a quick restart interrupts Kuaishou's idle wait and preserves a sibling browser session", { timeout: 30_000 }, async () => {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= fileURLToPath(new URL("../../.cache/playwright-browsers", import.meta.url));
  const { openKuaishouBrowserContext } = await import("../../packages/kuaishou-drama-automation/src/automation/shared-browser");
  const { startKuaishouDramaRuntime } = await import("../../packages/kuaishou-drama-automation/src/app/runtime");
  const profile = await mkdtemp(path.join(tmpdir(), "kuaishou-restart-"));
  const sibling = await openKuaishouBrowserContext(profile, { headless: true, channel: "chromium" });
  const controller = new RuntimeController<Awaited<ReturnType<typeof startKuaishouDramaRuntime>>>();
  try {
    await sibling.route("**/*", route => route.fulfill({ contentType: "text/html; charset=utf-8", body: "<label>短剧标题</label>" }));
    const siblingPage = sibling.pages()[0] ?? await sibling.newPage();
    let starts = 0;
    const idle = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const start = () => {
      const round = starts++;
      return startKuaishouDramaRuntime({
        userDataDir: profile, config: { browser: { headless: true } }, taskPollIntervalMs: 86_400_000,
        onLog: line => { if (line.includes("no claimable task")) idle[round]!.resolve(); },
      });
    };
    await controller.start(start);
    await waitForDownload(idle[0]!.promise, AbortSignal.timeout(10_000));
    const stopping = controller.stop();
    const [first, second] = await Promise.all([controller.start(start), controller.start(start)]);
    await stopping;
    await waitForDownload(idle[1]!.promise, AbortSignal.timeout(10_000));
    assert.equal(first, second);
    assert.equal(starts, 2);
    assert.equal(first.getStatus().running, true);
    assert.equal(siblingPage.isClosed(), false);
  } finally {
    await controller.stop();
    await sibling.close();
    await rm(profile, { recursive: true, force: true });
  }
});
