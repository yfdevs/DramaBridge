export const restoreCaptionInstruction = "字幕修复方式：补回正确字幕并匹配原样式。先裁掉原字幕，再补已核实的正确整句；保持原位置、字号、颜色、描边和出现时机，保留原声，不加黑底。人名、店名或正确写法不确定时待复核，不猜字。";
export function wantsRestoredCaptions(instructions: string) {
  return instructions.lastIndexOf("字幕修复方式：补回") > instructions.lastIndexOf("字幕修复方式：仅隐藏");
}
