import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import separation_worker as worker


class SeparationDeviceTests(unittest.TestCase):
    def test_inference_error_stays_on_selected_device(self):
        for device in ('cuda:0', 'mps', 'xpu', 'cpu'):
            separator = Mock()
            separator.separate_audio_file.side_effect = RuntimeError('inference failed')
            api = SimpleNamespace(Separator=Mock(return_value=separator), save_audio=Mock())
            with (self.subTest(device=device),
                  patch.dict(sys.modules, {'torch': Mock(), 'demucs.api': api}),
                  patch.object(worker, 'prefer_cached_model', return_value=True),
                  patch.object(worker, 'worker_device', return_value=device),
                  patch.object(worker, '_vocal_only_model', return_value=separator.model)):
                with self.assertRaisesRegex(RuntimeError, 'inference failed'):
                    worker.run(Path('audio.wav'), Path('output'))
                self.assertEqual(api.Separator.call_args.kwargs['device'], device)
                separator.separate_audio_file.assert_called_once()
                separator.model.to.assert_not_called()
                separator.update_parameter.assert_not_called()
                api.save_audio.assert_not_called()
