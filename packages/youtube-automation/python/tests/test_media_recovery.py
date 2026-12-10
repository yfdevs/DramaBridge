import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import upload_to_youtube as pipeline


class MediaRecoveryTests(unittest.TestCase):
    def test_unrelated_failure_does_not_retry(self):
        with patch.object(pipeline, 'run_ffmpeg') as run:
            self.assertFalse(pipeline._recover_aac_input(['-i', 'input.mp4'], b'permission denied'))
            run.assert_not_called()

    def test_rejects_truncated_or_undecodable_repair(self):
        from subprocess import CompletedProcess
        for duration, decodable in [(1, True), (3, False)]:
            with self.subTest(duration=duration, decodable=decodable), tempfile.TemporaryDirectory() as directory:
                source = Path(directory) / 'source.mp4'
                source.write_bytes(b'original')
                def repair(args):
                    Path(args[-1]).write_bytes(b'repaired')
                    return CompletedProcess(args, 0, stderr=b'')
                with patch.object(pipeline, 'run_ffmpeg', side_effect=repair) as run, \
                     patch.object(pipeline, 'input_duration', side_effect=[3, duration]), \
                     patch.object(pipeline, '_verify_video_decode', return_value=decodable):
                    self.assertFalse(pipeline._recover_aac_input(
                        ['-i', str(source), 'out.mp4'], b'[aac @ 1] Invalid data found'))
                    self.assertEqual(run.call_count, 1)
                    self.assertEqual(source.read_bytes(), b'original')

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_real_corrupt_aac_is_repaired_without_changing_original(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'source.mp4'
            output = Path(directory) / 'output.mp4'
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                            'color=size=64x64:rate=25:duration=3', '-f', 'lavfi', '-i',
                            'sine=frequency=440:duration=3', '-c:v', 'libx264', '-c:a', 'aac',
                            str(source)], check=True, capture_output=True)
            probe = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'a',
                                    '-show_packets', '-of', 'json', str(source)],
                                   check=True, capture_output=True, text=True)
            packet = json.loads(probe.stdout)['packets'][30]
            data = bytearray(source.read_bytes())
            start, size = int(packet['pos']), int(packet['size'])
            data[start:start + size] = bytes([255]) * size
            source.write_bytes(data)
            args = ['-xerror', '-err_detect', 'explode', '-i', str(source),
                    '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-c:a', 'aac', str(output)]
            failed = pipeline.run_ffmpeg(args)
            self.assertNotEqual(failed.returncode, 0)
            self.assertTrue(pipeline._recover_aac_input(args, failed.stderr))
            self.assertTrue(pipeline._verify_video_decode(output))
            self.assertEqual(source.read_bytes(), data)
            self.assertAlmostEqual(pipeline.input_duration(['-i', str(output)]), 3, delta=.25)


if __name__ == '__main__':
    unittest.main()


