import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "vite-plugin-electron";
import { createElectronOptions } from "../../internal/vite/electron.js";

test("development builds retain a complete lazy module graph outside production cleanup", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const options = createElectronOptions(root, true);
  assert.equal(options.main.vite.build.outDir, path.join(root, "dist-electron-dev"));
  assert.equal(options.preload.vite.build.outDir, options.main.vite.build.outDir);
  assert.equal(createElectronOptions(root).main.vite.build.outDir, undefined);
  const starts: string[][] = [];
  await options.main.onstart!({ startup: async argv => { starts.push(argv || []); } });
  assert.deepEqual(starts, [[path.join(root, "dist-electron-dev"), "--no-sandbox"]]);

  const temporary = await mkdtemp(path.join(os.tmpdir(), "dramabridge-dev-build-"));
  const outDir = path.join(temporary, "development");
  try {
    // Exercise the real main-process bundle, including the lazy platform imports.
    await build({
      ...options.main,
      vite: {
        ...options.main.vite,
        logLevel: "error",
        build: { ...options.main.vite.build, outDir },
      },
    });
    const metadata = JSON.parse(await readFile(path.join(outDir, "package.json"), "utf8"));
    const project = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    assert.equal(metadata.name, project.name);
    assert.equal(metadata.version, project.version);
    assert.equal(metadata.main, "dev-entry.mjs");
    assert.match(await readFile(path.join(outDir, metadata.main), "utf8"), /app\.setAppPath\(.+\);\nawait import\('\.\/main\.js'\)/);

    const runtimeEntry = await readFile(path.join(outDir, "main.js"), "utf8");
    assert.ok(runtimeEntry.indexOf("process.env.PLAYWRIGHT_BROWSERS_PATH ??=") >= 0);
    assert.ok(runtimeEntry.indexOf("process.env.PLAYWRIGHT_BROWSERS_PATH ??=") < runtimeEntry.indexOf("await import("),
      "configure the browser registry before loading the application graph");
    assert.doesNotMatch(runtimeEntry, /from\s*["'](?:playwright|\.\/)/,
      "the bootstrap must not statically load Playwright or application chunks");

    const names = await readdir(outDir);
    const files = new Set(names);
    let lazyImports = 0;
    for (const name of names.filter(name => name.endsWith(".js"))) {
      const source = await readFile(path.join(outDir, name), "utf8");
      for (const match of source.matchAll(/(?:from\s*|import\s*\(\s*)["']\.\/([^"']+\.js)["']/g)) {
        assert.ok(files.has(match[1]), `${name} references missing chunk ${match[1]}`);
        if (match[0].includes("import")) lazyImports++;
      }
    }
    assert.ok(lazyImports > 0, "platforms must remain lazy-loaded");
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});
