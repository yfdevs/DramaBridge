import sys
import unittest
from pathlib import Path
from unittest.mock import patch

import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
from accelerator import Accelerator, WINDOW, select_backend
from setup_runtime import cuda_build, runtime_status, verify_sttn


class Identity(torch.nn.Module):
    def forward(self, frames, mask):
        return frames[0]


class DeviceTests(unittest.TestCase):
    def test_driver_versions(self):
        self.assertEqual(cuda_build("| CUDA UMD Version: 13.3 |"), "cu128")
        self.assertEqual(cuda_build("CUDA   UMD Version : 12.8"), "cu128")
        self.assertIsNone(cuda_build("Driver Version: 600.0 CUDA UMD Version: N/A"))
        self.assertIsNone(cuda_build("RTX 5060 CUDA Version: 12.6"))
        self.assertEqual(cuda_build("CUDA Version: 13.0"), "cu128")
        self.assertEqual(cuda_build("CUDA Version: 12.7"), "cu126")
        self.assertIsNone(cuda_build("CUDA Version: 12.5"))
        self.assertIsNone(cuda_build(""))

    @patch("setup_runtime.query", return_value="CUDA UMD Version: 13.3")
    def test_cpu_wheel_and_unavailable_cuda_are_not_ready(self, _):
        with patch.object(torch.version, "cuda", None), patch.object(torch, "__version__", "2.10.0+cpu"):
            self.assertEqual(runtime_status(), "cu128")
            self.assertEqual(runtime_status(allow_cpu=True), "cpu")
        with patch.object(torch.version, "cuda", "12.8"), patch.object(torch, "__version__", "2.10.0+cu128"), \
                patch("torch.cuda.is_available", return_value=False):
            self.assertEqual(runtime_status(), "unavailable")
            self.assertEqual(runtime_status(allow_cpu=True), "unavailable")

    @patch("setup_runtime.query", return_value="CUDA UMD Version: 13.3")
    @patch("torch.cuda.get_device_capability", return_value=(12, 0))
    @patch("torch.cuda.is_available", return_value=True)
    def test_existing_cuda_build_is_checked_against_gpu(self, *_):
        with patch.object(torch.version, "cuda", "12.8"):
            self.assertEqual(runtime_status(), "cuda")
        with patch.object(torch.version, "cuda", "12.6"), patch.object(torch, "__version__", "2.10.0+cu126"):
            self.assertEqual(runtime_status(), "cu128")

    @patch("engine.Engine")
    def test_sttn_probe_rejects_silent_cpu_fallback(self, engine):
        accelerator = engine.return_value.accelerator
        accelerator.backend = "cuda"
        accelerator.error = "GPU failed"
        with self.assertRaisesRegex(RuntimeError, "GPU failed"):
            verify_sttn("models")
        engine.return_value.repair.assert_called_once()

    @patch("torch.cuda.is_available", return_value=True)
    @patch("torch.cuda.get_device_name", return_value="NVIDIA")
    def test_cuda_priority(self, *_):
        self.assertEqual(select_backend(), ("cuda", "NVIDIA"))

    @patch("accelerator.select_backend", return_value=("openvino", "Intel"))
    def test_fallback_retries_same_frames_and_does_not_retry_broken_device(self, _):
        frames = torch.rand(1, WINDOW, 3, 2, 2)
        masks = torch.zeros(WINDOW, 1, 2, 2)
        for failure in (RuntimeError("device lost"), torch.full_like(frames[0], float("nan"))):
            backend = Accelerator()
            with patch.object(backend, "_run", side_effect=[failure]) as run:
                for _ in range(2):
                    result = backend.infer(Identity(), frames, masks)
                    torch.testing.assert_close(result, frames[0])
                self.assertEqual(run.call_count, 1)
                self.assertEqual(backend.used, {"CPU"})
                self.assertIn("Intel", backend.error)

    @patch("accelerator.select_backend", return_value=("openvino", "Intel"))
    def test_compilation_is_reused_but_short_groups_are_not_padded(self, _):
        backend = Accelerator()
        model = Identity()
        frames = torch.rand(1, WINDOW, 3, 2, 2)
        masks = torch.zeros(WINDOW, 1, 2, 2)
        with patch("accelerator.compile_intel", return_value=lambda arrays: arrays[0][0]) as compile_graph:
            for count in (WINDOW, 2, WINDOW):
                result = backend.infer(model, frames[:, :count], masks[:count])
                torch.testing.assert_close(result, frames[0, :count])
            self.assertEqual(compile_graph.call_count, 1)
            self.assertEqual(backend.used, {"CPU", "Intel"})
