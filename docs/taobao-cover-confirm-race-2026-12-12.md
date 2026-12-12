# 淘宝封面二次确认超时排查

用户提供的 `app-2026-12-12.json` 中，周周漫剧任务 1442《中奖之后见人心》卡在封面应用阶段，而不是网盘下载或封面生成阶段。

## 原始日志

- 09:47:51 网盘资源准备完成。
- 09:49:00 生成 1440×1920 JPEG，307450 字节。
- 09:49:22 点击裁剪确定。
- 09:49:28 进入“确认应用图片”。
- 09:50:29 第二次确认的 `locator.click` 超时 60000ms。

该点击首先匹配 `next-btn next-medium next-btn-normal` 按钮，但被 `tbd-modal-wrap` 拦截；随后目标不可见，直到超时。日志的“页面或服务响应超时”是包装后的通用提示，不能据此判定网络故障。

## ego 实测

在用户已登录的 TaskSpace 5 中进入空白创建表单，复用图片空间已有原图（1440×1920）测试封面上传。未填写真实任务、未点击最终“确认创建”。

点击裁剪“确定”后，每约 200ms 读取窗口和表单图片状态：

1. 图片选择窗口（`tbd-modal`）和裁剪窗口（`next-dialog`）均仍在 DOM 中且可见。
2. 约 652ms 后，表单出现新图片 URL；两个窗口分别进入 `tbd-zoom-leave`、`fadeOutUp` 退出动画。
3. 约 860ms 后，图片选择窗口隐藏，表单原图加载完成，尺寸 1440×1920；裁剪窗口仍处于退出动画。
4. 约 1064ms 后，裁剪窗口被移除。整个过程没有再点击图片空间“确认”，封面已经回填。

时间从首次点击后采样算起，只代表本轮观测，不是固定时序保证。原始状态记录：`C:/Users/maded/ego/taobao-debug-20261212/transition.json`。

## 根因与代码位置

`packages/taobao-drama-automation/src/automation/collection.ts` 的 `selectTaobaoCollectionCover` 在等待裁剪窗口隐藏后，只检查一次 `mediaDialog.isVisible()`，然后等待并点击图片空间“确认”。

两个弹窗使用不同组件和退出动画；“此刻还可见”不能证明仍需人工确认。自动回填、遮罩退出、按钮消失与这次额外点击并发，造成日志中的遮挡和不可见超时。本次实测证实自动回填与窗口退出重叠；未重新运行用户设备上的历史任务，无法重现其完全相同的毫秒级时序。

建议将后续等待改成“封面已回填 / 图片选择窗口稳定且确实需要确认 / 明确错误”三种状态竞争。封面已经回填时立即成功；可选确认点击期间如果窗口自行关闭，应重新核对封面后成功返回。不能以强制点击或单纯增加超时来修复。

## REA

从当前页面 resource inventory 确认实际创建页脚本为：

`https://g.alicdn.com/merchant-micro-apps/guanghe-creator/0.3.156/js/p_collect-create-index.js`

下载到 `C:/Users/maded/ego/taobao-debug-20261212/scripts/p_collect-create-index.js` 后交由 REA 静态分析。原文可以核对图片组件配置 `selectClip: true`、`uploadClip: true`、`multipleCount: 1`、`aspectRatio: ["3:4"]`、`minWidth: 1080`、`minHeight: 1440`。静态分析不能证明动画时序；时序结论来自 ego 的实际交互与采样。

同一文件约字符偏移 2549505 附近的封面组件 `u6` 中，`getImage` 回调 `b` 在 `d.success` 时先调用 `onChange(data.url)`，随后调用 `g(false)` 关闭选择窗口。这直接解释为什么上传裁剪成功后可以自动回填，不需要再点第二次确认。字符偏移只用于这份下载内容，不是原始源码行号。

首轮仅完成诊断和浏览器验证，没有修改业务代码，没有重新领取或提交真实任务；随后授权的代码修改见下节。

## 后续代码修复

用户随后授权修改代码，已调整 `selectTaobaoCollectionCover`：裁剪后持续检查新封面是否真实加载并回填，保留旧版需要二次确认的路径；可选确认先检查按钮可操作性，单次点击最多等待 750ms，自动关窗造成的点击超时会回到状态检查。确认已点击后不再重复点击。无法回填时报告明确的 `TAOBAO_DRAMA_COVER_APPLY_TIMEOUT`，不以“文件已选择”充当上传成功。

成功检查排除操作前已有的图片 URL，并要求图片加载成功，避免把旧封面或未加载的预览当成结果。二次确认兼容“确 认”等带空格文案，等待过程中继续检查“获取图片信息失败”。

新增回归覆盖遮罩拦截后自动关窗、关窗后预览延迟、旧封面替换、手动二次确认带空格、裁剪后图片信息错误。未改变最终提交后的至少 10 秒结算期及成功核实逻辑。

验证结果：淘宝包全量测试 183/183 通过（合集测试单独运行 32/32 通过）；根项目 `pnpm exec tsc --noEmit`、淘宝包与微信视频号包 check/build 全部通过。`pnpm exec vite build` 因仓库无 vite 命令不可运行，改用现有 `pnpm exec vp build`，前端和 Electron 构建成功。测试日志：`.cache/taobao-cover-confirm-tests-20261212.log`；构建日志：`.cache/taobao-cover-confirm-build-20261212.log`。尚未打包安装到用户客户端，也未重新提交真实任务。

REA 本轮分析已结束，父 Evidence ID：`ev_bc0a828f5e890232c35fc3247eae63733dc216688b800f8c0c985944866dc274`。解析所选创建页脚本成功，恢复 573 个模块；语义图达到本次节点上限，覆盖为 partial，不能据此声称完整分析了网站。结果保存于 `C:/Users/maded/ego/taobao-debug-20261212/rea-summary.json`。文件 SHA-256：`BA496757AB0B596A6C8C5D4AA9AC287B58FEB83B6F13E2C20C6CCF3830E0BD01`。
