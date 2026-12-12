// 写入改剧报告，随工具计划提供给剪辑模型。
export const pinduoduoRepairActions = {
  unverifiedCorrection: "错字已定位但正确写法未核实，不能自动补字幕；先确认正确整句。",
  restoreCaption:
    "裁掉原字幕，按原位置、字号、字体、颜色和描边补回已校对的正确整句，保留原声、不加黑底；分别核对裁切范围和补字出现时间。",
  hideCaption:
    "只放大裁切，将整条原字幕移出画面；保留音轨，不补字、不替换字幕、不加黑块。核对所有镜头及字幕持续范围。",
  unverifiedCaption: "原帧文字或独立校对依据不足，不能把ASR中的错字当作原字幕错误；先回放确认。",
  missingConclusion: "模型未生成可校验的结论，请结合 observations.txt 回放原片。",
  checkNarration: "核对字幕是否为有意保留的旁白或前后句延留，再决定是否修改。",
  checkBoundaries: "回听边界处是否从句中开始或在句尾提前结束，再决定是否调整字幕或使用完整素材。",
  checkContent:
    "按运营规则处理命中字幕及对应音频；回放核实原话、字幕区域和完整起止范围后同步删除，不以普通口语为由跳过。",
  missingEvidence: "部分画面或音轨证据缺失，核对报告中列出的范围。",
  checkDuration: "核对完整片源与成片时长。",
  checkFeedback: "平台反馈的内容问题尚未定位，请按本集规则回放确认。",
  reviewSource: "未定位可自动修改的问题，复核原片。",
  cutDialogue: (cut: { start: number; end: number }) =>
    `整句剪除 ${cut.start.toFixed(2)}–${cut.end.toFixed(2)} 秒音视频，同步移除命中字幕和对白；导出后复检，不得仅替换字幕留下原声。`,
  normalize: (requirements: readonly { name: string; target: string }[]) =>
    requirements.map((item) => item.name + " " + item.target).join("，") +
    "，保留画幅比例和音轨，导出后实测。",
};
