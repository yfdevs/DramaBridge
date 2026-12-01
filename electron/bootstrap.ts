import { app } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Playwright caches its browser registry on first import. Configure the shared
// runtime before loading any application modules, including static dependencies.
process.env.PLAYWRIGHT_BROWSERS_PATH ??= app.isPackaged
  ? path.join(process.resourcesPath, "playwright-browsers")
  : path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".cache", "playwright-browsers");

await import("./main");
