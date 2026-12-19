import type { FeishuRunnerState } from "../feishu/task-types";

export const tiktokRecreationModes = ["100", "60"] as const;
export type TiktokRecreationMode = (typeof tiktokRecreationModes)[number];
export type TiktokRecreationWorkspace = FeishuRunnerState & {
  modes: Record<TiktokRecreationMode, FeishuRunnerState>;
};

export function parseTiktokRecreationModes(value: unknown): TiktokRecreationMode[] {
  if (value === undefined) return ["100"];
  if (
    !Array.isArray(value) ||
    !value.length ||
    value.some((mode) => !tiktokRecreationModes.includes(mode))
  ) {
    throw new Error("请选择 100% 或 60%，也可以同时选择两种");
  }
  return [...new Set(value)] as TiktokRecreationMode[];
}
