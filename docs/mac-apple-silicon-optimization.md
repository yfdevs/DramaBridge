# Apple Silicon 视频处理优化

日期：2026-12-11。范围：M 系列 Mac 的 YouTube 视频处理、共享体积限制转码及原生媒体工具。Mac 构建继续仅支持 ARM64。

## 已实现

- YouTube H.264/H.265 转码优先实测目标规格的 Apple VideoToolbox 编码器；对应路径启用 VideoToolbox 解码。编码器测试和实际处理失败均有 CPU 回退。保留兼容画面直接复制、HEVC 参数集一致性检查、完整解码和逐帧时间轴校验。
- 静音压缩支持同样的 Apple 硬件解码/编码；硬件失败清除失败输出并重试 CPU，任务取消直接停止。仍只在压缩文件更小时采用结果。
- 人声分离自动实测 MPS 计算与 Demucs 的频谱路径，通过后使用 MPS。模型推理异常仍使用相同模型和参数回退 CPU；不更换模型或降低分离参数。MPS 的频谱运算沿用 Demucs 的 CPU 兼容路径，神经网络在 GPU 执行。
- 共享体积限制转码在 Mac 优先使用 VideoToolbox；初始化失败回退软件编码。首次硬件输出未达体积、码率或时长要求时，最后一轮使用既有 CPU 编码，继续执行输出校验。无损压缩不改为有损硬件编码。
- 共享 FFprobe 选择真正的 ARM64 包；打包时也替换旧 FFprobe 包中的 Intel 文件，使用 `lipo -archs` 检查 FFmpeg 与两份 FFprobe 的实际架构，避免只根据目录名判断。
- 修复 AAC 拼接的填充累积：逐集解码音轨，精确对齐目标采样数后以 ALAC 拼接；中间文件仅存音频，避免额外复制整段画面。未放宽原有成片校验阈值。合并版本升为 `merge-safe-cfr-v9`，旧处理缓存自动失效。
- 修复 macOS Python 环境测试对 `/var` 与 `/private/var` 的路径别名误判。
- 修复 Mac 打包原生验证在释放 ONNX 后调用 `process.exit()` 导致的原生互斥锁崩溃；Mac 使用正常退出，让 Node 执行原生清理。Windows 的原有退出方式保留。

## 本机验证

- YouTube TypeScript 测试：88 项全部通过，串行运行避免多个浏览器测试争抢时序。
- Python 测试：118 项通过，包含真实 H.264/HEVC 硬件转码与合并、AAC 修复、取消与硬件失败回退、真实 MPS 模型测试。
- MPS 与 CPU 对同一段 16 秒双声道合成音频执行相同 htdemucs 模型、shifts=1、overlap=0.25，输出长度和数值通过比较。一次本机测试约为 MPS 2.4 秒、CPU 6.6 秒；另一次预热结果为 1.6 秒与 7.0 秒。这个短样本不能作为整剧、所有 M 系列机型或下载上传耗时的速度承诺。
- 65 秒双声道文件通过真实分离 worker，验证 MPS 实际使用、无 CPU 重试、保存文件可解码、采样数完整、输出无 NaN/Inf。
- 共享转码的 ARM64 架构、体积、时长测试通过；原有视频调速、尺寸、最低码率测试通过。视频工具包 21 项测试通过，包括无损处理。
- 根 TypeScript、Electron TypeScript、微信包检查及构建、YouTube/媒体包检查及构建通过。仓库已使用 Vite Plus，`pnpm exec vite build` 没有对应可执行命令；等价的完整应用构建 `pnpm build:app` 通过。
- `pnpm package:mac --dir` 生成 ARM64 APP；安装包内 FFmpeg/FFprobe 架构检查，以及 SQLite、Sharp、CLIP、OCR、canvas、原子写入原生验证通过。使用包内 Python 源码和媒体工具，另以隔离目录启动/检查/停止真实 Python 桥接成功。

## 复验

```sh
pnpm youtube-drama:check
pnpm youtube-drama:build
# 使用已安装 Python 依赖的解释器所在目录置于 PATH 前端
node --import tsx --test --test-concurrency=1 packages/youtube-automation/tests/*.test.ts
node --import tsx --test packages/media-assets/tests/mac-video-transcode.test.ts
pnpm build:app
pnpm package:mac --dir
```

Python 的真实 MPS 模型测试位于 `python/tests/test_mps_model.py`，要求准备好 Python 依赖与完整模型缓存；缺失时跳过，不在测试中下载模型。模型缓存目录可通过工具环境变量 `HF_HOME` 指向独立验证目录。此次使用 Python 3.12.16、PyTorch 2.15.0、Demucs 4.1.0。

## 尚未验证的范围

实际 Google 授权、真实 YouTube 上传及网页版权设置、真实百度素材和小时级整剧未在本次验证中执行。APP 沿用 ad-hoc 签名，未增加 Developer ID 公证。旧 `tests/electron/youtube-bridge-smoke.test.ts` 仍依赖已移除的页面 heading，当前在“ YouTube 配置”定位处失败；它的 UI 验收不能算通过，本次原生媒体与包内 Python 桥接验证已单独执行。

技术参考：[PyTorch MPS](https://docs.pytorch.org/docs/stable/notes/mps.html)。
