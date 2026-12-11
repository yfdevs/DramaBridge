from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import acceleration
import upload_to_youtube as pipeline
from separation_worker import _separate_with_fallback


class AccelerationTests(unittest.TestCase):
    def test_mps_must_pass_compute_check_and_cpu_preference_is_respected(self):
        torch = SimpleNamespace(backends=SimpleNamespace(mps=SimpleNamespace(is_available=lambda: True)))
        with patch.object(acceleration.sys, 'platform', 'darwin'), patch.object(acceleration, 'kernel_check') as check:
            self.assertEqual(acceleration.verified_device(torch), ('mps', []))
            check.assert_called_once_with(torch, 'mps')
            check.reset_mock()
            self.assertEqual(acceleration.verified_device(torch, 'cpu'), ('cpu', []))
            check.assert_not_called()
            check.side_effect = RuntimeError('MPS operator unavailable')
            device, errors = acceleration.verified_device(torch)
            self.assertEqual(device, 'cpu')
            self.assertIn('MPS operator unavailable', errors[0])

    def test_failed_gpu_separation_retries_on_cpu_and_clears_gpu_cache(self):
        from unittest.mock import Mock
        separator = Mock()
        separator.separate_audio_file.side_effect = [RuntimeError('MPS out of memory'), ('audio', {'vocals': 'result'})]
        torch = SimpleNamespace(mps=Mock())
        self.assertEqual(_separate_with_fallback(separator, 'track.wav', 'mps', torch)[1]['vocals'], 'result')
        separator.model.to.assert_called_once_with('cpu')
        separator.update_parameter.assert_called_once_with(device='cpu')
        torch.mps.empty_cache.assert_called_once()

    def test_unavailable_video_hardware_falls_back_to_software(self):
        with patch.object(pipeline, '_encoder_works', return_value=False):
            self.assertEqual(pipeline._select_h264_encoder(1280, 720, '30'), pipeline.CPU_ENCODER)
            self.assertEqual(pipeline._select_merge_encoder(dict(codec_name='hevc', width=1280, height=720,
                                                                r_frame_rate='30')), pipeline.CPU_HEVC_ENCODER)

    def test_failed_hardware_compression_removes_partial_and_retries_cpu_but_cancel_does_not(self):
        with tempfile.TemporaryDirectory() as temp:
            source, output = Path(temp) / 'input.mp4', Path(temp) / 'output.mp4'
            source.write_bytes(b'original')
            hardware = ('h264_videotoolbox', 'Apple', ['-c:v', 'h264_videotoolbox'])
            calls = []

            def encode(args):
                self.assertFalse(output.exists())
                calls.append(args[args.index('-c:v') + 1])
                if len(calls) == 1:
                    output.write_bytes(b'broken')
                    raise SystemExit('hardware session failed')
                output.write_bytes(b'valid')

            with patch.object(pipeline.sys, 'platform', 'darwin'), \
                    patch.object(pipeline, '_probe_video_target', return_value=(1280, 720, '30')), \
                    patch.object(pipeline, '_select_h264_encoder', return_value=hardware), \
                    patch.object(pipeline, '_run_ffmpeg', side_effect=encode) as run:
                pipeline._compress_muted_video(source, output)
                self.assertEqual(calls, ['h264_videotoolbox', 'libx264'])
                self.assertEqual(output.read_bytes(), b'valid')
                self.assertEqual(source.read_bytes(), b'original')
                run.reset_mock(side_effect=True)
                run.side_effect = pipeline.PipelineStopped('cancelled')
                with self.assertRaises(pipeline.PipelineStopped):
                    pipeline._compress_muted_video(source, output)
                self.assertEqual(run.call_count, 1)

    @unittest.skipUnless(sys.platform == 'darwin' and platform.machine() == 'arm64'
                         and shutil.which('ffmpeg') and shutil.which('ffprobe'), 'Apple Silicon media tools required')
    def test_real_videotoolbox_outputs_decode_and_keep_timestamps(self):
        with tempfile.TemporaryDirectory() as temp:
            for codec in ('h264', 'hevc'):
                with self.subTest(codec=codec):
                    encoder = pipeline._select_merge_encoder(dict(codec_name=codec, width=1280, height=720,
                                                                  r_frame_rate='30'))
                    self.assertEqual(encoder[0], f'{codec}_videotoolbox')
                    output = Path(temp) / f'{codec}.mp4'
                    subprocess.run(['ffmpeg', '-nostdin', '-v', 'error', '-f', 'lavfi', '-i',
                                    'testsrc2=s=1280x720:r=30:d=1', '-f', 'lavfi', '-i', 'sine=duration=1',
                                    '-vf', 'format=nv12', *encoder[2], '-c:a', 'aac', str(output)],
                                   check=True, capture_output=True)
                    signature = pipeline._probe_stream_signature(output)
                    video = pipeline._video_signature(signature)
                    self.assertEqual(video['codec_name'], codec)
                    self.assertEqual(int(video['nb_frames']), 30)
                    self.assertAlmostEqual(float(video['duration']), 1, places=2)
                    self.assertTrue(pipeline._verify_video_decode(output))
                    normalized = Path(temp) / f'{codec}-normalized.mp4'
                    pipeline._normalize_for_merge(output, normalized, 1280, 720, '30', encoder[2])
                    self.assertTrue(pipeline._verify_video_decode(normalized))
                    merged = Path(temp) / f'{codec}-merged.mp4'
                    # Normalizing to AAC may expose an additional encoder tail.
                    # The merge must preserve that tail, adding whole frames
                    # rather than forcing the result back to exactly 2 seconds.
                    audio_seconds = sum(float(next(s for s in pipeline._probe_stream_signature(p)
                                                   if s['codec_type'] == 'audio')['duration'])
                                        for p in (output, normalized))
                    pipeline.merge_videos([output, normalized], merged, Path(temp) / f'{codec}-work')
                    duration = float(pipeline._video_signature(pipeline._probe_stream_signature(merged))['duration'])
                    self.assertGreaterEqual(duration + .00001, audio_seconds)
                    self.assertLessEqual(duration, audio_seconds + 2 / 30)


if __name__ == '__main__':
    unittest.main()
