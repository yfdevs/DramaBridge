import { rename } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

// Windows readers and virus scanners can briefly prevent replacing an existing
// file. Keep the previous file visible until an atomic rename succeeds.
export async function renamePublishedFile(source, destination, {
  renameFile = rename,
  wait = setTimeout,
  platform = process.platform,
} = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      await renameFile(source, destination);
      return;
    } catch (error) {
      if (platform !== "win32" || !["EPERM", "EACCES", "EBUSY"].includes(error.code) || attempt >= 9) {
        throw error;
      }
      await wait(Math.min(100 * 2 ** attempt, 1000));
    }
  }
}
