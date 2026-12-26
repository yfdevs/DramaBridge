# @dramabridge/subtitle-removal

本地批量处理短剧视频。传入绝对路径列表，每个视频独立检测，无需框选。成片保存在各自原目录的 `erased/<原名>.mp4`，重名时追加 ` (2)`、` (3)`。原文件保留。

## 使用

从仓库根目录执行，传入绝对路径，避免 pnpm 切换工作目录影响相对路径。

```powershell
pnpm --filter @dramabridge/subtitle-removal erase "D:\剧集\01.mp4" "D:\剧集\02.mp4"
```

在依赖此工作区包的 Node 项目中调用（需要支持 TypeScript 源码）。

```ts
import { removeSubtitles } from "@dramabridge/subtitle-removal";

const results = await removeSubtitles(["D:/剧集/01.mp4", "E:/素材/02.mov"]);
```

可选第二个参数 `{ python, modelDir }` 指定受信任的 Python 解释器和模型代码目录。默认优先使用包内 .venv。每批复用一个进程，按输入顺序返回 completed、skipped 或 failed。单项失败后继续，进程启动失败则整个调用抛错。

## 新环境安装

桌面端大狗熊任务会在切片前检查环境。已有可用环境时直接复用，否则使用本机 64 位 Python 3.12 或自动下载的独立解释器，在应用用户数据目录的 `subtitle-removal` 下安装依赖。首次安装需要联网，显卡组件可能占用数 GB。请保留这个目录以便下次使用。

在 packages/subtitle-removal 下使用 Python 3.12，Windows 示例：

```powershell
pnpm run setup
pnpm test
```

macOS/Linux 的解释器路径为 `.venv/bin/python`。setup 从 [VSR 固定版本](https://github.com/YaoFANGUK/video-subtitle-remover/tree/66241f64c1be5ea6673bb33d10862324258e97ad/backend) 下载 STTN-DET 网络定义和权重，核验 SHA-256，去掉训练专用代码。模型与虚拟环境不入库。分发前需核实上游代码、权重和编解码器授权。运行阶段视频留在本机。

## 显卡选择

首次安装或换电脑后运行一次 `pnpm run setup`。安装器在包内创建或复用 .venv，处理视频时不下载依赖。

- NVIDIA 通过 nvidia-smi 检查驱动支持的 CUDA 版本，选择 [PyTorch 2.10 官方 CUDA 12.8 或 12.6 包](https://pytorch.org/get-started/previous-versions/)。安装文件可能需要数 GB 空间。
- Windows x64 的 Python 3.12 环境直接下载对应的 PyTorch 安装包并校验 SHA-256，下载出错时会尝试另一处官方下载地址。普通依赖沿用 pip 配置的源。CUDA 安装失败时，桌面端会检查可用的 CPU 版本并提示降速。同一次运行的后续任务会复用检查通过的 CPU 环境，重启应用后可再次尝试安装 CUDA。
- Windows Intel 显卡使用 OpenVINO。AMD 显卡尝试 DirectML，属于实验支持。运行时依次尝试检测 CUDA、OpenVINO GPU、DirectML，均不可用时使用 CPU。
- 首次使用 OpenVINO 或 DirectML 时在内存中编译，按输入尺寸在同一批次内复用。切镜和末尾不足 6 帧的小组用 CPU。显卡推理失败会重做当前组，后续使用 CPU。结果的 devices 列出实际参与修复的设备，fallback 记录降级原因。

## 范围

- RapidOCR 在长边最多 960 像素的画面上逐帧检测文字，再将坐标映射回原始分辨率。偏移字幕、小字和特殊字体可能漏检，居中招牌或片名可能误擦。建议先试一集。
- Windows 桌面版使用 CUDA 12.8 或 12.9 版 PyTorch 时会尝试单独安装 ONNX Runtime GPU 1.24.4。字幕检测使用 CUDA 时可在进度中看到「检测 CUDA」。组件不可用或推理失败时，自动改用 CPU 检测。
- STTN 以最多 6 帧为一组，画面变化较大时提前分组。所有设备处理窄字幕带时使用 432×120 的局部画面，其余情况使用 432×240。检测和编码可以与显卡修复重叠。仅在检测框及其边缘合成，复杂背景可能留下痕迹。
- PyAV 解码并重编码 H.264 MP4，CUDA 设备优先尝试 NVENC，失败后用 libx264 重做当前片段。沿用帧时间戳，复制音轨，去掉独立字幕轨。无字幕轨且全片没有命中时跳过，不保留输出。暂不支持带旋转标记、缺失时间戳或音轨无法封装到 MP4 的视频。按 8 位 SDR 处理，避免用于 HDR 素材。
