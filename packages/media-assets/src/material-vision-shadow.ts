import { compareMaterialImages } from "./material-vision.js";

type ShadowEvent = {
  task: "poster" | "ownership";
  root: string;
  rules: string[];
  elapsedMs: number;
  result: Awaited<ReturnType<typeof compareMaterialImages>>;
};
let report: ((event: ShadowEvent) => void) | undefined;
export function configureMaterialVisionShadow(sink: (event: ShadowEvent) => void) {
  report = sink;
}
export function isMaterialVisionShadowEnabled() {
  return report !== undefined;
}

export async function observeMaterialVision(
  task: ShadowEvent["task"],
  root: string,
  files: string[],
  rules: string[],
  title: string,
  deferReport = false,
) {
  const sink = report;
  if (!sink) return;
  const start = performance.now();
  try {
    const result = await compareMaterialImages(files, { root, title });
    const elapsedMs = performance.now() - start;
    const finish = () => {
      try {
        sink({ task, root, rules, result, elapsedMs });
      } catch (e) {
        console.warn("[material-vision-shadow]", e);
      }
    };
    if (deferReport) return finish;
    finish();
  } catch (e) {
    console.warn("[material-vision-shadow]", e);
  }
}
