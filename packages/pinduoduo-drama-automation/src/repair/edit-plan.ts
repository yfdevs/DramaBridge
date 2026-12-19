import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export const editPlanText = z.string().trim().min(1).max(2000);

export function renderedPlan(
  keep: "all" | [number, number][],
  timing: { speed: number; keptSeconds: number; durationSeconds: number },
) {
  const seconds = (n: number) => String(Number(n.toFixed(3)));
  const ranges =
    keep === "all"
      ? "保留整集"
      : "保留原片 " + keep.map(([a, b]) => seconds(a) + "–" + seconds(b) + " 秒").join("、");
  const speed = timing.speed < 1 ? "音画同步慢放至 " + seconds(timing.speed) + " 倍速" : "保持原速";
  return (
    ranges +
    "，共 " +
    seconds(timing.keptSeconds) +
    " 秒。" +
    speed +
    "，导出 30 帧成片 " +
    seconds(timing.durationSeconds) +
    " 秒。"
  );
}

// Historical media comparisons are separate from instructions written by the editor.
// A measurement can never stand in for approval of an edit or follow it to a new file.
const evidenceRow = z.object({
  feedId: z.string().regex(/^[1-9]\d*$/),
  sha: z.string().regex(/^[a-f0-9]{64}$/),
  summary: editPlanText,
});
export async function readEditEvidence(dir: string) {
  const lines = await readFile(join(dir, "edit-evidence.jsonl"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });
  const byVersion = new Map<string, string>();
  for (const line of lines.split("\n").filter(Boolean)) {
    try {
      const row = evidenceRow.parse(JSON.parse(line));
      byVersion.set(row.feedId + "/" + row.sha, row.summary);
    } catch {
      // An optional comparison must not prevent access to the actual task history.
    }
  }
  return byVersion;
}
