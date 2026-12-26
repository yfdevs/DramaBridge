import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from pathlib import Path

import av
import cv2
import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from engine import Engine, subtitle_mask
from worker import batch, publish, transcode, HardwareEncodeError


class TestRemoval(unittest.TestCase):
    def test_cuda_band_changes_reuse_weights_and_keep_unmasked_pixels(self):
        engine = Engine(detection=False)
        engine.accelerator.backend = "cuda"
        original = torch.Tensor.to

        def simulate_device(tensor, *args, **kwargs):
            if args and args[0] == "cuda":
                return tensor
            return original(tensor, *args, **kwargs)

        # Use real STTN weights on CPU, substituting only device transfers.
        with patch.object(torch.nn.Module, "to", lambda model, *_: model), \
                patch.object(torch.Tensor, "to", simulate_device):
            cached = None
            for height, grid in [(20, (108, 30)), (80, (108, 60)), (20, (108, 30))]:
                image = np.full((240, 432, 3), 128, dtype=np.uint8)
                mask = np.zeros((240, 432), dtype=np.uint8)
                mask[120:120 + height, 90:320] = 255
                image[mask > 0] = 255
                engine.repair([image], [mask])
                self.assertIsNone(engine.accelerator.error)
                model = engine.accelerator.compiled["cuda"]
                if cached is not None:
                    self.assertIs(model, cached)
                cached = model
                self.assertEqual(model.transformer[0].attention.patchsize[0], grid)
                self.assertTrue((image[mask == 0] == 128).all())
                self.assertLess(image[mask > 0].mean(), 200)

    def test_detector_failure_retries_same_picture_and_keeps_cpu_detector(self):
        engine = Engine(detection=False)
        engine.ocr_device = "CUDA"
        engine.ocr = Mock(side_effect=RuntimeError("out of memory"))
        image = np.zeros((240, 432, 3), dtype=np.uint8)
        with patch("engine.make_detector") as make:
            make.return_value.return_value = ([[[100, 165], [300, 165], [300, 190], [100, 190]]], None)
            for _ in range(2):
                self.assertEqual(engine.detect(image)[175, 200], 255)
            make.assert_called_once_with(False)
            self.assertEqual(engine.ocr_device, "CPU")
            self.assertEqual(make.return_value.call_count, 2)

    def test_failed_nvenc_restarts_only_current_clip_and_disables_later_attempts(self):
        engine = Engine(detection=False)
        engine.accelerator.backend = "cuda"
        with tempfile.TemporaryDirectory() as tmp, patch("worker.encode_video") as encode:
            part = Path(tmp) / "part.mp4"
            part.write_bytes(b"incomplete")
            encode.side_effect = [HardwareEncodeError("session limit"), (7, 0, False), (5, 0, False)]
            self.assertEqual(transcode("first", part, engine), (7, 0, False))
            self.assertFalse(part.exists())
            self.assertEqual(transcode("second", part, engine), (5, 0, False))
            self.assertEqual([call.args[-1] for call in encode.call_args_list], [True, False, False])

    def test_filter(self):
        logo = [[5, 180], [50, 180], [50, 200], [5, 200]]
        dialogue = [[100, 165], [300, 165], [300, 190], [100, 190]]
        mask = subtitle_mask((240, 432), [logo, dialogue])
        self.assertEqual(mask[185, 25], 0)
        self.assertEqual(mask[175, 200], 255)

    def test_no_overwrite(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "new.mp4"
            source.write_bytes(b"new")
            (root / "clip.mp4").write_bytes(b"old")
            self.assertEqual(publish(source, root, "clip").name, "clip (2).mp4")
            self.assertEqual((root / "clip.mp4").read_bytes(), b"old")

    def test_real_batch(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            paths = [root / "损坏.mp4", root / "空白.mp4", root / "对白.mp4"]
            paths[0].write_bytes(b"bad")
            for path in paths[1:]:
                with av.open(str(path), "w") as out:
                    video = out.add_stream("libx264", rate=24)
                    video.width, video.height = 432, 240
                    image = np.full((240, 432, 3), 128, dtype=np.uint8)
                    if path == paths[2]:
                        cv2.putText(image, "HELLO WORLD", (100, 195), 0, 1, (255, 255, 255), 2)
                    for _ in range(3):
                        out.mux(video.encode(av.VideoFrame.from_ndarray(image, format="bgr24")))
                    out.mux(video.encode())
            original = paths[2].read_bytes()
            updates = []
            results = list(batch(list(map(str, paths)), Engine(), progress=updates.append))
            self.assertEqual([(p["index"], p["frames"]) for p in updates],
                             [(1, 0), (1, 3), (2, 0), (2, 3)])
            self.assertEqual(updates[-1]["total"], 3)
            self.assertGreater(updates[-1]["fps"], 0)
            self.assertEqual([r["status"] for r in results],
                             ["failed", "skipped", "completed"], results)
            self.assertEqual(paths[2].read_bytes(), original)
            self.assertEqual(results[2]["repairedFrames"], 3)
            output = root / "erased" / paths[2].name
            self.assertEqual(list(output.parent.iterdir()), [output])
            with av.open(str(output)) as video:
                frames = list(video.decode(video=0))
                self.assertEqual(len(frames), 3)
                for frame in frames:
                    after = frame.to_ndarray(format="bgr24")
                    self.assertLess(after[170:200, 100:320].std(), 10)
