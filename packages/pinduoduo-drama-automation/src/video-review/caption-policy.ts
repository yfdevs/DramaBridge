export { restoreCaptionInstruction } from "@dramabridge/platform-prompts";
export function wantsRestoredCaptions(instructions: string) {
  return instructions.lastIndexOf("字幕修复方式：补回") > instructions.lastIndexOf("字幕修复方式：仅隐藏");
}
