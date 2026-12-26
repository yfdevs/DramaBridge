import importlib.util
import sys
from pathlib import Path

import cv2
import numpy as np
import torch
from accelerator import Accelerator

DEFAULT_DIR = Path(__file__).resolve().parent.parent / "models"


def subtitle_mask(shape, boxes):
    height, width = shape[:2]
    mask = np.zeros((height, width), np.uint8)
    for box in boxes:
        polygon = np.rint(box).astype(np.int32)
        x, y, w, h = cv2.boundingRect(polygon)
        # Dialogue is usually horizontal and roughly centered. Ignore corner badges.
        if not (0.012 * height <= h <= 0.17 * height and w >= 0.85 * h):
            continue
        if abs(x + w / 2 - width / 2) > width * 0.19 or y < height * 0.1:
            continue
        pad = max(2, round(h * 0.16))
        cv2.fillConvexPoly(mask, polygon, 255)
        cv2.polylines(mask, [polygon], True, 255, pad * 2)
    return mask


def make_detector(cuda):
    from rapidocr_onnxruntime import RapidOCR
    return RapidOCR(intra_op_num_threads=3, inter_op_num_threads=1,
                    det_limit_type="max", max_side_len=960, det_use_cuda=cuda)


class Engine:
    def __init__(self, directory=DEFAULT_DIR, *, detection=True):
        self.directory = Path(directory)
        self.accelerator = Accelerator()
        torch.set_num_threads(min(6, torch.get_num_threads()))
        cv2.setNumThreads(1)
        # Detect on a reduced image but let RapidOCR map polygons to source pixels.
        # Its default minimum-side resize otherwise even enlarges small frames.
        self.ocr_device = "CPU"
        self.encoder = "libx264"
        self.nvenc_failed = False
        if detection:
            self.ocr = self._detector()
        self.model = None

    def _detector(self):
        root = Path(sys.prefix) / "cuda-ocr"
        if self.accelerator.backend == "cuda" and (root / "onnxruntime/__init__.py").is_file():
            sys.path.insert(0, str(root))
            try:
                detector = make_detector(True)
                session = detector.text_det.infer.session
                if session.get_providers()[0] == "CUDAExecutionProvider":
                    session.disable_fallback()
                    self.ocr_device = "CUDA"
                return detector
            except Exception as error:
                print(f"CUDA 字幕检测初始化失败，改用 CPU。{error}", file=sys.stderr)
            finally:
                sys.path.remove(str(root))
        return make_detector(False)

    @property
    def device(self):
        return self.accelerator.device

    def detect(self, frame):
        try:
            boxes, _ = self.ocr(frame, use_cls=False, use_rec=False)
        except Exception as error:
            if self.ocr_device != "CUDA":
                raise
            print(f"CUDA 字幕检测失败，改用 CPU 重试当前帧。{error}", file=sys.stderr)
            self.ocr_device = "CPU"
            self.ocr = make_detector(False)
            boxes, _ = self.ocr(frame, use_cls=False, use_rec=False)
        return subtitle_mask(frame.shape, boxes or [])

    def load(self):
        source = self.directory / "generator.py"
        weights = self.directory / "sttn.pth"
        if not source.is_file() or not weights.is_file():
            raise RuntimeError("缺少 STTN 模型，请先运行 python python/setup_models.py")
        spec = importlib.util.spec_from_file_location("sttn_generator", source)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        model = module.InpaintGenerator(init_weights=False)
        model.load_state_dict(torch.load(weights, map_location="cpu", weights_only=True)["netG"])
        self.model = model.eval()
        if self.accelerator.backend != "cuda":
            self.model.to(memory_format=torch.channels_last)

    @torch.no_grad()
    def repair(self, frames, masks):
        if not any(mask.any() for mask in masks):
            return
        if self.model is None:
            self.load()
        height, width = masks[0].shape
        # A narrow dialogue row needs less vertical context. Keep horizontal
        # resolution and pixel scale; each attention grid must tile the feature map.
        _, y, _, h = cv2.boundingRect(np.maximum.reduce(masks))
        narrow = h * 3 <= width * 120 / 432
        size = (432, 120 if narrow else 240)
        grid = [(108, 30), (36, 15), (18, 10), (9, 5)] if narrow else [
            (108, 60), (36, 20), (18, 10), (9, 5)]
        for block in self.model.transformer:
            block.attention.patchsize = grid
        band = min(height, max(round(width * size[1] / 432), h * 2))
        top = max(0, min(height - band, y + (h - band) // 2))
        rows = slice(top, top + band)
        pixels = np.stack([cv2.resize(f[rows], size) for f in frames])
        holes = np.stack([cv2.resize(m[rows], size, interpolation=cv2.INTER_AREA)
                          for m in masks])
        rgb = torch.from_numpy(pixels[..., ::-1].copy())
        data = rgb.permute(0, 3, 1, 2).float() / 127.5 - 1
        mask = torch.from_numpy(holes > 0).float().unsqueeze(1)
        result = self.accelerator.infer(self.model, (data * (1 - mask)).unsqueeze(0), mask)
        images = ((result + 1) * 127.5).byte().permute(0, 2, 3, 1).cpu().numpy()
        for frame, hole, image in zip(frames, masks, images):
            if hole.any():
                patch = cv2.resize(image[:, :, ::-1], (width, band))
                blend(frame[rows], patch, hole[rows])


def blend(original, patch, mask):
    # Use nearby intact pixels to compensate for local decoder color drift.
    x, y, w, h = cv2.boundingRect(mask)
    area = np.s_[max(0, y-12):y+h+12, max(0, x-12):x+w+12]
    dest, generated, hole = original[area], patch[area], mask[area]
    border = cv2.dilate(hole, np.ones((15, 15), np.uint8)) - hole
    delta = np.subtract(cv2.mean(dest, border)[:3], cv2.mean(generated, border)[:3])
    corrected = np.clip(generated.astype(np.float32) + delta.clip(-12, 12), 0, 255)
    alpha = np.minimum(cv2.distanceTransform(hole, cv2.DIST_L2, 3) / 3, 1)[..., None]
    dest[:] = np.rint(dest * (1 - alpha) + corrected * alpha).astype(np.uint8)
