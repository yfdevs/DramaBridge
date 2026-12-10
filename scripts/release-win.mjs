import console from "node:console";
import { execa } from "execa";
import { URL } from "node:url";
import { withReleaseVersion } from "./release-version.mjs";
import { publishRelease, checkPublishTarget, publishOptions } from "./publish-file-server.mjs";

try {
  // Fail before building or bumping the version if the local server is unavailable.
  const options = publishOptions();
  await checkPublishTarget(options);
  await withReleaseVersion(new URL("../package.json", import.meta.url), async version => {
    await execa("node", ["scripts/package-electron-hoisted.mjs", "--build-app", "--win", "--x64", "--publish", "never"], {
      preferLocal: true,
      stdio: "inherit",
      windowsHide: true,
    });
    await publishRelease(version, options);
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
