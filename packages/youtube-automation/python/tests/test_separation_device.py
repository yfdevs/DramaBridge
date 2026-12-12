import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import separation_worker as worker


class SeparationDeviceTests(unittest.TestCase):
    def test_gpu_failure_releases_buffers_and_reports_cpu_before_retry(self):
        separator = Mock()
        separator.separate_audio_file.side_effect = [RuntimeError('out of memory'), 'vocals']
        torch = SimpleNamespace(cuda=Mock())
        with patch.object(worker, 'emit') as emit, patch.object(worker.gc, 'collect'), \
                patch.object(worker.random, 'getstate', return_value='original') as getstate, \
                patch.object(worker.random, 'setstate') as setstate:
            result = worker._separate_with_fallback(separator, Path('audio.wav'), 'cuda:0', torch)
        self.assertEqual(result, 'vocals')
        separator.model.to.assert_called_once_with('cpu')
        separator.update_parameter.assert_called_once_with(device='cpu')
        torch.cuda.empty_cache.assert_called_once()
        getstate.assert_called_once()
        setstate.assert_called_once_with('original')
        emit.assert_called_once_with('separating', device='cpu', message='GPU 推理未完成，已改用 CPU 重新分离人声')

    def test_successful_gpu_inference_never_falls_back(self):
        separator = Mock()
        separator.separate_audio_file.return_value = 'gpu-vocals'
        with patch.object(worker, 'emit') as emit:
            self.assertEqual(worker._separate_with_fallback(separator, Path('audio.wav'), 'cuda', SimpleNamespace()), 'gpu-vocals')
        separator.model.to.assert_not_called()
        emit.assert_not_called()

    def test_cpu_errors_are_not_retried_as_gpu_failures(self):
        separator = Mock()
        separator.separate_audio_file.side_effect = RuntimeError('bad audio')
        with patch.object(worker, 'emit') as emit, self.assertRaisesRegex(RuntimeError, 'bad audio'):
            worker._separate_with_fallback(separator, Path('audio.wav'), 'cpu', SimpleNamespace())
        separator.separate_audio_file.assert_called_once()
        separator.model.to.assert_not_called()
        emit.assert_not_called()
