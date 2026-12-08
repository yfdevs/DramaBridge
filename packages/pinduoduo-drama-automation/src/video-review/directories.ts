import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

export async function createNumberedDirectory(parent: string, action: string) {
  for (let index = 1; ; index++) {
    const directory = path.join(parent, `第${String(index).padStart(2, "0")}次${action}`);
    try { await mkdir(directory); return directory; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export function repairReplayToken(directory: string) {
  const name = path.basename(directory);
  const version = /^第(\d+)次分析$/.exec(path.basename(path.dirname(directory)));
  if (name !== "过程文件" || !version) return name;
  const episode = path.dirname(path.dirname(directory));
  const identity = [path.basename(path.dirname(episode)), path.basename(episode), version[1]].join("/");
  return "analysis-" + createHash("sha256").update(identity).digest("hex").slice(0, 24);
}
