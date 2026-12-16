import { cp } from "node:fs/promises";

// pnpm runs each package script in its own workspace directory.
await cp("src/assets", "dist/assets", { recursive: true });
