"""Install the verified inference portion of VSR STTN and its matching weights."""
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.request import urlopen

BASE = "https://raw.githubusercontent.com/YaoFANGUK/video-subtitle-remover/66241f64c1be5ea6673bb33d10862324258e97ad/backend"
SOURCE = "f2ceabe3f81ce79d911aae4add724c0074068ebc9d097aa4f81049e4dbec502e"
WEIGHTS = "25b0c2c30042d82efd1893bd42ec726764262d94115393a1718f8d65d2a7817b"
GENERATOR = "f184e04e04c8200a10b8cab906879d1df3615e9340e4bbbbfa1bdbb7893b3b0c"


def download(name):
    with urlopen(f"{BASE}/{name}", timeout=90) as response:
        return response.read()


def install(directory, fetch=download):
    directory.mkdir(exist_ok=True, parents=True)
    model_file = directory / "sttn.pth"
    generator_file = directory / "generator.py"
    weights = model_file.read_bytes() if model_file.is_file() else b""
    if sha256(weights).hexdigest() != WEIGHTS:
        weights = fetch("models/sttn-det/sttn.pth")
    elif generator_file.is_file() and sha256(generator_file.read_text(encoding="utf-8").encode()).hexdigest() == GENERATOR:
        return
    source = fetch("inpaint/sttn/network_sttn.py")
    if sha256(source).hexdigest() != SOURCE or sha256(weights).hexdigest() != WEIGHTS:
        raise ValueError("STTN 文件校验失败，请重新下载")
    # Omit the training-only discriminator and its two unused imports.
    code = source.decode().split("class Discriminator(")[0]
    code = "\n".join(line for line in code.splitlines()
                     if not line.startswith(("import torchvision.", "from backend.")))
    with TemporaryDirectory(dir=directory) as tmp:
        generator = Path(tmp) / "generator.py"
        generator.write_text(f"# Adapted for inference from {BASE}/inpaint/sttn/network_sttn.py\n{code}\n",
                             encoding="utf-8")
        model = Path(tmp) / "sttn.pth"
        model.write_bytes(weights)
        model.replace(directory / model.name)
        generator.replace(directory / generator.name)


if __name__ == "__main__":
    import sys
    if len(sys.argv) == 2:
        install(Path(sys.argv[1]))
    else:
        from setup_runtime import setup
        setup()
        install(Path(__file__).resolve().parent.parent / "models")
