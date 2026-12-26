import { spawnSync } from "node:child_process";
import { resolvePython } from "../src/index.js";

const result = spawnSync(resolvePython(), ["-m", "unittest", "discover", "-s", "tests"], {
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
