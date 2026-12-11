"""Real-model checks run only with a prepared Demucs environment/model cache."""
import contextlib
import io
from pathlib import Path
import random
import sys
import tempfile
import time
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))


@unittest.skipUnless(sys.platform == 'darwin', 'Apple MPS required')
class MpsModelTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            import torch
        except ImportError:
            raise unittest.SkipTest('prepared PyTorch environment required')
        if not torch.backends.mps.is_available():
            raise unittest.SkipTest('MPS unavailable')
        from separation_worker import prefer_cached_model
        if not prefer_cached_model():
            raise unittest.SkipTest('complete cached htdemucs model required; tests never download weights')
        cls.torch = torch

    def test_real_model_mps_matches_cpu_across_multiple_windows(self):
        from acceleration import verified_device
        from demucs.api import Separator
        from separation_worker import _vocal_only_model
        torch = self.torch
        self.assertEqual(verified_device(torch)[0], 'mps')
        torch.set_num_threads(8)
        torch.manual_seed(17)
        wave = torch.randn(2, 44100 * 16) * .05
        separator = Separator(model='htdemucs', device='mps', shifts=1, overlap=.25, jobs=0, progress=False)
        separator._model = _vocal_only_model(separator.model)
        outputs = {}
        for device in ('mps', 'cpu'):
            random.seed(17)
            separator.update_parameter(device=device)
            start = time.monotonic()
            _, sources = separator.separate_tensor(wave, sr=44100)
            outputs[device] = sources['vocals'].cpu()
            self.assertEqual(tuple(outputs[device].shape), (2, 44100 * 16))
            self.assertTrue(torch.isfinite(outputs[device]).all().item())
            print(f'{device}: 16s audio in {time.monotonic() - start:.3f}s', flush=True)
        torch.testing.assert_close(outputs['mps'], outputs['cpu'], rtol=.002, atol=.00002)

    def test_worker_saves_complete_audio_using_mps_without_cpu_retry(self):
        from demucs.api import save_audio
        from separation_worker import run
        torch = self.torch
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            source = root / 'long.wav'
            save_audio(torch.randn(2, 44100 * 65) * .05, source, samplerate=44100)
            captured = io.StringIO()
            with contextlib.redirect_stdout(captured):
                output = run(source, root / 'separated')
            self.assertTrue(output.is_file())
            self.assertFalse(output.with_name('vocals.partial.wav').exists())
            self.assertIn('/ mps /', captured.getvalue())
            self.assertNotIn('CPU 重试', captured.getvalue())
            import sphn
            samples, rate = sphn.read(str(output))
            self.assertEqual(rate, 44100)
            self.assertEqual(tuple(samples.shape), (2, 44100 * 65))
            self.assertTrue(torch.isfinite(torch.from_numpy(samples)).all().item())


if __name__ == '__main__':
    unittest.main()
