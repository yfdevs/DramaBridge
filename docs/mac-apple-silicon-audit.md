# Apple Silicon 适配审查

这是优化前的审查基线。后续修复和验证结果见 [优化记录](mac-apple-silicon-optimization.md)。

审查日期：2026-12-11。范围：当前工作树的 macOS M 系列支持，重点检查 YouTube 与视频处理。此次为审查，未修改运行代码。

## 结论

已有 ARM64 桌面打包和 YouTube 运行环境适配，但不能认定已完成 Mac 原生适配与硬件加速。YouTube 的 Apple 视频编码和 MPS 人声分离尚未接入，且自带工具链的真实合并测试存在失败。

## 已有支持

- `electron-builder.json5` 的 Mac 目标仅为 ARM64 DMG/ZIP；`scripts/packaging-target.mjs` 拒绝 Intel、Rosetta、Universal 和其他系统交叉打包。对应 4 项测试通过。
- 本机 `ffmpeg-static` 为 Mach-O ARM64；YouTube 专用入口使用 `@ffprobe-installer/darwin-arm64`，本机该 FFprobe 也为 Mach-O ARM64。
- 自带 FFmpeg 实测 `h264_videotoolbox`、`hevc_videotoolbox` 均可编码 1280×720、30 fps 两帧，指定 `-allow_sw 0`，退出码均为 0。此结果证明短样本硬件编码可用，不代表长视频稳定性或速度基准。
- Python 安装引导具备 macOS ARM64 uv 资源、下载校验和独立 Python 3.12 环境。4 项安装引导测试通过；静音处理测试通过。

## 待处理问题

1. **YouTube 没有调用 Apple 视频编码。** `python/app/upload_to_youtube.py` 的 H.264/HEVC 候选只有 NVENC、AMF、QSV，失败后选择 libx264/libx265。静音高画质压缩直接写死 libx264。因此当前 Mac 没有通过这条链路获得 VideoToolbox 编码加速。
2. **人声分离使用 CPU。** `python/app/acceleration.py:verified_device` 只探测 CUDA/XPU，不探测 MPS；README 明确说明 macOS 使用 CPU。不能仅修改设备字符串便认定完整 Demucs 模型已兼容，应验证真实模型、长音频、内存占用及 CPU 回退。
3. **真实合并测试失败。** 给 Python 临时注入应用自带 ARM64 FFmpeg/FFprobe 路径，执行 `python3 -m unittest discover -s packages/youtube-automation/python/tests -p 'test_merge*.py' -v`：12 项中 11 项通过，`test_real_merge_preserves_tone_after_source_video_ends` 失败。成片音轨 2.020136 秒，完整目标约 1.967 秒，超过当前 0.05 秒阈值，流水线主动停止。测试使用合成短素材；尚未确定长素材影响范围，不能通过放宽阈值替代音画验证。
4. **共享 FFprobe 尚有 Intel 二进制风险。** `packages/media-assets/src/video-transcode.ts:resolveFfprobeExecutablePath` 仍选择 `ffprobe-static`。本机其 `bin/darwin/arm64/ffprobe` 经 `file` 检查实际是 x86_64。YouTube 专用入口已绕过该问题，共享工具和打包校验仍需统一，并对真正的 Mach-O 架构做校验。当前本机文件不能证明重新安装依赖后或最终安装包也必然相同。
5. **共享转码也有 CPU 路径。** `packages/media-assets/src/video-transcode.ts` 的体积限制转码采用 libx264 两遍编码；`packages/video-separation` 多条转码路径也使用 libx264。无损压缩的要求需单独保留，不能直接以有损硬件编码替代。
6. **部分 Mac 测试未通过。** 独立运行 Python 环境测试失败于 `/var/...` 与 `/private/var/...` 的字符串比较，属于路径别名测试问题，不能据此认定 Python 无法启动。Content ID 合成浏览器测试在整套执行中失败，随后单独复跑 6/6 通过，属于待排查的偶发问题，不能认定网页版权操作已可靠适配。
7. **分发与真实平台仍未验收。** Mac 当前为 ad-hoc 签名，未启用 notarization；此次未生成并启动最终 DMG/APP，也未进行真实 Google 授权、YouTube 上传、版权维护、百度下载或完整模型人声分离验收。

## 验证范围

- YouTube TypeScript 检查通过；Mac 打包目标测试 4/4 通过；媒体工具路径选择测试通过。
- 安装引导与静音、环境测试独立执行：6 项中 5 项通过，1 项路径别名断言失败。
- YouTube 全套 TypeScript 测试出现 Content ID 失败，后续网页测试长时间无输出，此次主动中断，未获得全套结果；Content ID 单独复跑全部通过。不能将本次检查描述为完整测试通过。
- 系统 Python 为 3.9。直接运行全部 Python 测试共 111 项：4 项错误、4 项跳过；错误来自系统 PATH 没有 FFmpeg 以及缺少 Google SDK/requests。这不能作为应用自管理 Python 环境失败的证据。随后专门注入自带工具路径复测合并，发现上述真实媒体失败。
- 源码及本机短样本支持上述审查结论，不能支撑“所有 M 系列机型与真实 YouTube 任务已验收”的声明。

## 后续顺序

先解决自带工具链的合并校验失败和共享 FFprobe 架构问题，再为 YouTube 转码、静音压缩接入经过目标规格实测的 VideoToolbox，并保留失败回退。随后验证 Demucs 的 MPS 完整推理及内存表现，最后以实际打包应用执行完整任务验收。
