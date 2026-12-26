"""Install and recheck the subtitle package's private virtualenv."""
import platform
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

# Digests from the official PyTorch wheel indexes for CPython 3.12, Windows x64.
WINDOWS_TORCH = {
    "cu128": "fbde8f6a9ec8c76979a0d14df21c10b9e5cab6f0d106a73ca73e2179bc597cae",
    "cu126": "95d8409b8a15191de4c2958e86ca47f3ea8f9739b994ee4ca0e7586f37336413",
}


class InstallError(RuntimeError):
    pass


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
    result = subprocess.run([str(python), "-E", "-s", "-X", "utf8", "-m", "pip", "install",
                             "--disable-pip-version-check", "--no-cache-dir", "--progress-bar", "off",
                             "--timeout", "60", "--retries", "2", *packages],
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8", errors="replace")
    if result.returncode:
        lines = [line.strip() for line in result.stdout.splitlines() if line.strip()]
        reasons = [line for line in lines if re.search(
            r"^ERROR:|Error:|timed out|CERTIFICATE_VERIFY_FAILED|WinError|Errno", line, re.I)]
        detail = " ".join((reasons or lines)[-3:]) or f"pip 退出码 {result.returncode}"
        raise InstallError(re.sub(r"https?://\S+", "[下载地址]", detail)[:700])


def windows_cuda_wheel(build):
    return (sys.platform == "win32" and sys.version_info[:2] == (3, 12)
            and platform.machine().lower() in ("amd64", "x86_64") and build in WINDOWS_TORCH)


def install_cuda(build, python):
    if build not in WINDOWS_TORCH:
        raise ValueError("无效的 CUDA 安装版本")
    if not windows_cuda_wheel(build):
        install(f"torch==2.10.0+{build}", "--index-url", f"https://download.pytorch.org/whl/{build}",
                python=python)
        return
    # Keep ordinary dependencies on pip's configured index. Only torch needs
    # the PyTorch CDN. Both official hosts serve the same wheel.
    wheel = f"whl/{build}/torch-2.10.0%2B{build}-cp312-cp312-win_amd64.whl#sha256={WINDOWS_TORCH[build]}"
    try:
        install(f"https://download.pytorch.org/{wheel}", python=python)
    except InstallError as error:
        if re.search(r"Errno (28|13)\b|WinError (5|32|112)\b", str(error)):
            raise
        install(f"https://download-r2.pytorch.org/{wheel}", python=python)


def try_cuda(build, python):
    try:
        install_cuda(build, python)
    except InstallError as error:
        if not windows_cuda_wheel(build):
            raise
        # The standard Windows torch wheel in requirements.txt runs on CPU.
        # The desktop will check the actual installed package before using it.
        print(f"CUDA_FALLBACK {build} {error}", flush=True)


def runtime_status(allow_cpu=False):
    import torch
    build = cuda_build(query("nvidia-smi"))
    if torch.version.cuda and torch.cuda.is_available():
        # A working CUDA build may already be newer than our pinned wheel.
        if not (build == "cu128" and torch.cuda.get_device_capability()[0] >= 10
                and tuple(map(int, torch.version.cuda.split(".")[:2])) < (12, 8)):
            return "cuda"
    if build and torch.__version__.endswith("+" + build):
        return "unavailable"
    if allow_cpu and torch.version.cuda is None and torch.ones(1).item() == 1:
        return "cpu"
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
        try_cuda(build, PYTHON)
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
        except InstallError:
            print("可选显卡依赖安装失败，未启用的设备将使用 CPU", file=sys.stderr)


def main():
    if sys.argv[1:2] in (["--repair-cuda"], ["--install-ocr"]):
        # This process must not import torch before pip replaces its DLLs on Windows.
        if sys.prefix == sys.base_prefix or Path(sys.prefix).name != ".venv":
            raise RuntimeError("只能修复字幕擦除专用虚拟环境")
        if sys.argv[1] == "--install-ocr":
            Path(sys.prefix, "cuda-ocr").mkdir(exist_ok=True)
            install_ocr()
        else:
            try_cuda(sys.argv[2], sys.executable)
    elif sys.argv[1:2] == ["--verify-sttn"]:
        verify_sttn(sys.argv[2])
    else:
        setup()


if __name__ == "__main__":
    try:
        main()
    except InstallError as error:
        sys.exit(f"pip 安装失败，{error}")
