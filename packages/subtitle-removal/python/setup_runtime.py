"""Install and recheck the subtitle package's private virtualenv."""
import re
import subprocess
import sys
import venv
from tempfile import TemporaryDirectory
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ENV = (Path(sys.argv[1]) if __name__ == "__main__" and len(sys.argv) > 1
       and not sys.argv[1].startswith("--") else ROOT) / ".venv"
PYTHON = ENV / ("Scripts/python.exe" if sys.platform == "win32" else "bin/python")


def query(*command):
    try:
        return subprocess.check_output(command, timeout=12, text=True, errors="replace",
                                       stderr=subprocess.DEVNULL)
    except (OSError, subprocess.SubprocessError):
        return ""


def cuda_build(status):
    match = re.search(r"\bCUDA\s+(?:UMD\s+)?Version\s*:\s*(\d+)\.(\d+)", status, re.I)
    if match:
        supported = tuple(map(int, match.groups()))
        if supported >= (12, 8):
            return "cu128"
        if supported >= (12, 6) and not re.search(r"\bRTX\s*50\d{2}\b", status, re.I):
            return "cu126"
    return None


def install(*packages, python=PYTHON):
    subprocess.run([str(python), "-E", "-s", "-m", "pip", "install", "--disable-pip-version-check",
                    "--no-cache-dir", "--progress-bar", "off", *packages], check=True)


def install_cuda(build, python):
    if build not in ("cu126", "cu128"):
        raise ValueError("无效的 CUDA 安装版本")
    install(f"torch==2.10.0+{build}", "--index-url", f"https://download.pytorch.org/whl/{build}",
            python=python)


def runtime_status():
    import torch
    build = cuda_build(query("nvidia-smi"))
    if torch.version.cuda and torch.cuda.is_available():
        # A working CUDA build may already be newer than our pinned wheel.
        if not (build == "cu128" and torch.cuda.get_device_capability()[0] >= 10
                and tuple(map(int, torch.version.cuda.split(".")[:2])) < (12, 8)):
            return "cuda"
    if build and torch.__version__.endswith("+" + build):
        return "unavailable"
    return build or "ready"


def needs_cuda_ocr():
    import torch
    return (sys.platform == "win32" and torch.version.cuda in ("12.8", "12.9")
            and not Path(sys.prefix, "cuda-ocr", "onnxruntime", "__init__.py").is_file())


def install_ocr():
    # Keep the stock CPU package intact. Check the new wheel in a fresh process
    # before making it visible to the worker.
    root = Path(sys.prefix)
    with TemporaryDirectory(dir=root) as tmp:
        install("--target", tmp, "--no-deps", "onnxruntime-gpu==1.24.4", python=sys.executable)
        subprocess.run([sys.executable, "-I", "-c",
                        "import sys,torch; sys.path.insert(0,sys.argv[1]); import onnxruntime as ort; "
                        "assert 'CUDAExecutionProvider' in ort.get_available_providers()", tmp], check=True)
        Path(tmp, "onnxruntime").rename(root / "cuda-ocr" / "onnxruntime")


def verify_sttn(directory):
    import numpy as np
    from engine import Engine
    engine = Engine(directory, detection=False)
    if engine.accelerator.backend != "cuda":
        raise RuntimeError("PyTorch 未启用 CUDA")
    frame = np.zeros((240, 432, 3), dtype=np.uint8)
    mask = np.zeros(frame.shape[:2], dtype=np.uint8)
    mask[170:190, 130:300] = 255
    engine.repair([frame], [mask])
    if engine.accelerator.error or engine.accelerator.backend != "cuda":
        raise RuntimeError(engine.accelerator.error or "STTN 未使用 CUDA")
    print(engine.accelerator.device)


def setup():
    if not PYTHON.is_file() or query(str(PYTHON), "-I", "-c", "print(1)").strip() != "1":
        venv.create(ENV, with_pip=True)
    build = cuda_build(query("nvidia-smi"))
    if build and query(str(PYTHON), "-c", "import torch; print(torch.cuda.is_available())").strip() != "True":
        install_cuda(build, PYTHON)
    install("-r", str(ROOT / "python" / "requirements.txt"))
    if sys.platform == "win32":
        names = query("powershell.exe", "-NoProfile", "-Command",
                      "(Get-CimInstance Win32_VideoController).Name").lower()
        try:
            if "intel" in names:
                install("openvino==2026.5.1")
            if "radeon" in names or "amd" in names:
                # Keep the DML wheel separate from RapidOCR's stock onnxruntime.
                install("onnx>=1.17,<2")
                install("--target", str(ENV / "directml"), "--no-deps", "--upgrade",
                        "onnxruntime-directml>=1.20,<2")
        except subprocess.CalledProcessError:
            print("可选显卡依赖安装失败，未启用的设备将使用 CPU", file=sys.stderr)


if __name__ == "__main__":
    if sys.argv[1:2] in (["--repair-cuda"], ["--install-ocr"]):
        # This process must not import torch before pip replaces its DLLs on Windows.
        if sys.prefix == sys.base_prefix or Path(sys.prefix).name != ".venv":
            raise RuntimeError("只能修复字幕擦除专用虚拟环境")
        if sys.argv[1] == "--install-ocr":
            Path(sys.prefix, "cuda-ocr").mkdir(exist_ok=True)
            install_ocr()
        else:
            install_cuda(sys.argv[2], sys.executable)
    elif sys.argv[1:2] == ["--verify-sttn"]:
        verify_sttn(sys.argv[2])
    else:
        setup()
