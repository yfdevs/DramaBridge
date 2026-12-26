import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "python"))
import setup_runtime as runtime


class InstallTests(unittest.TestCase):
    @patch("setup_runtime.windows_cuda_wheel", return_value=True)
    @patch("setup_runtime.install")
    def test_second_official_host_uses_same_pinned_wheel(self, install, _):
        for build in ("cu126", "cu128"):
            install.reset_mock()
            install.side_effect = [runtime.InstallError("timed out"), None]
            runtime.install_cuda(build, "venv-python")
            primary, alternate = install.call_args_list
            self.assertEqual(primary.kwargs["python"], "venv-python")
            self.assertIn(f"torch-2.10.0%2B{build}-cp312-cp312-win_amd64.whl#sha256=", primary.args[0])
            self.assertEqual(primary.args[0].replace("download.", "download-r2."), alternate.args[0])
            self.assertRegex(alternate.args[0], r"sha256=[0-9a-f]{64}$")

    @patch("setup_runtime.windows_cuda_wheel", return_value=True)
    @patch("setup_runtime.query", side_effect=["1", "CUDA Version: 12.8", "False", ""])
    @patch("setup_runtime.PYTHON", Path(__file__))
    @patch("setup_runtime.install")
    @patch("builtins.print")
    def test_fresh_install_still_installs_base_requirements_after_cuda_failure(self, output, install, *_):
        install.side_effect = [runtime.InstallError("timeout"), runtime.InstallError("network down"), None]
        runtime.setup()
        output.assert_called_once_with("CUDA_FALLBACK cu128 network down", flush=True)
        self.assertEqual(install.call_args.args[0], "-r")

    @patch("setup_runtime.subprocess.run")
    def test_pip_reports_disk_error_without_leaking_url_or_repeating_the_download(self, run):
        run.return_value.returncode = 1
        run.return_value.stdout = "ERROR: [Errno 28] No space left https://example.com/token\n"
        with patch("setup_runtime.windows_cuda_wheel", return_value=True):
            with self.assertRaises(runtime.InstallError) as failure:
                runtime.install_cuda("cu128", "venv-python")
        self.assertEqual(run.call_count, 1)
        self.assertIn("No space left", str(failure.exception))
        self.assertNotIn("token", str(failure.exception))

    def test_invalid_cuda_version_is_rejected(self):
        with self.assertRaises(ValueError):
            runtime.install_cuda("unknown", "venv-python")
