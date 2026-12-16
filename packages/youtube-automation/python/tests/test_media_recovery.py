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
import media_repair
from pipeline_failure import describe_failure


class MediaRecoveryTests(unittest.TestCase):
    def test_concat_timestamp_conflict_is_recoverable_and_not_bad_media(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            failure = subprocess.CompletedProcess([], 1, stderr=b'Non-monotonic DTS in output stream 0:0')
            with patch.object(pipeline, 'run_ffmpeg', return_value=failure):
                with self.assertRaisesRegex(SystemExit, '拼接时间戳冲突') as error:
                    pipeline._run_concat_copy([root / 'source.mp4'], root / 'out.mp4', root / 'concat.txt')
            self.assertTrue(media_repair.media_failure(error.exception))
            self.assertEqual(describe_failure(error.exception, 'merging')['code'], 'MERGE_TIMESTAMP_CONFLICT')
            for message in ('视频拼接失败', '合并成片校验失败', '修复后拼接或成片校验失败'):
                self.assertTrue(media_repair.media_failure(message))
                self.assertEqual(describe_failure(message, 'merging')['code'], 'MERGE_FAILED')

    def test_unrelated_failure_does_not_retry(self):
        with patch.object(pipeline, 'run_ffmpeg') as run:
            self.assertFalse(pipeline._recover_media_inputs(['-i', 'input.mp4'], b'permission denied'))
            run.assert_not_called()

    def test_merge_validation_failure_automatically_rebuilds_and_retries(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(pipeline, '_merge_videos_once', side_effect=[
                    SystemExit('修复后拼接或成片校验失败'), None]) as merge, \
                 patch.object(pipeline, 'repair_source', return_value=root / 'fixed.mp4') as repair:
                pipeline.merge_videos([root / 'source.mov'], root / 'out.mp4', root)
                self.assertEqual(merge.call_count, 2)
                self.assertTrue(repair.call_args.kwargs['canonical'])
                self.assertEqual(merge.call_args.args[0], [root / 'fixed.mp4'])

    def test_cancellation_and_disk_errors_never_trigger_repair(self):
        for error in [pipeline.PipelineStopped('停止'), SystemExit('No space left on device')]:
            with patch.object(pipeline, '_merge_videos_once', side_effect=error), \
                 patch.object(pipeline, 'repair_source') as repair:
                with self.assertRaises(SystemExit):
                    pipeline.merge_videos([Path('source')], Path('out'), Path('work'))
                repair.assert_not_called()

    def test_concat_disk_error_keeps_its_cause_and_does_not_reencode(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            failure = subprocess.CompletedProcess([], 1, stderr=b'No space left on device')
            with patch.object(pipeline, 'run_ffmpeg', return_value=failure), \
                 patch.object(pipeline, '_merge_videos_once', side_effect=lambda *args:
                     pipeline._run_concat_copy([root / 'source.mp4'], root / 'output.mp4', root / 'concat.txt')), \
                 patch.object(pipeline, 'repair_source') as repair:
                with self.assertRaisesRegex(SystemExit, 'No space left'):
                    pipeline.merge_videos([root / 'source.mp4'], root / 'output.mp4', root)
                repair.assert_not_called()

    def test_multi_input_recovery_keeps_separated_audio_and_aac_output(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source, vocals = root / 'video.mp4', root / 'vocals.wav'
            source.write_bytes(b'video')
            vocals.write_bytes(b'vocals')
            args = ['-i', str(source), '-i', str(vocals), '-map', '0:v:0', '-map', '1:a:0',
                    '-c:v', 'copy', '-c:a', 'copy', str(root / 'out.mp4')]
            with patch.object(pipeline, 'repair_source', return_value=root / 'fixed.mp4') as repair, \
                 patch.object(pipeline, 'run_ffmpeg', return_value=subprocess.CompletedProcess([], 0)) as run:
                self.assertTrue(pipeline._recover_media_inputs(args, b'Invalid data found'))
                repair.assert_called_once()
                retry = run.call_args.args[0]
                self.assertEqual(retry[3], str(vocals))
                self.assertEqual(retry[retry.index('-c:a') + 1], 'aac')
                self.assertEqual(vocals.read_bytes(), b'vocals')

    def test_merge_recovery_is_bounded(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            with patch.object(pipeline, '_merge_videos_once', side_effect=SystemExit('拼接或成片校验失败')) as merge, \
                 patch.object(pipeline, 'repair_source', return_value=root / 'fixed.mp4'):
                with self.assertRaisesRegex(SystemExit, '自动修复及重新合并后仍未通过校验'):
                    pipeline.merge_videos([root / 'source'], root / 'out', root)
                self.assertEqual(merge.call_count, 2)

    def test_each_stream_is_checked_not_only_container_duration(self):
        original = ({'format': {'duration': '3'}},
                    {'codec_type': 'video', 'duration': '3', 'r_frame_rate': '30/1'},
                    {'codec_type': 'audio', 'duration': '3'})
        truncated = (original[0], original[1], {'codec_type': 'audio', 'duration': '1'})
        with patch.object(media_repair, 'probe', return_value=truncated), \
             patch.object(media_repair, 'run_media_process') as run:
            with self.assertRaisesRegex(RuntimeError, 'audio时长不符'):
                media_repair.validate(Path('repaired'), original)
            run.assert_not_called()

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_real_damaged_h264_falls_back_to_software(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'damaged.mp4'
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                            'testsrc2=size=160x90:rate=30:duration=2', '-f', 'lavfi', '-i',
                            'sine=duration=2', '-c:v', 'libx264', '-c:a', 'aac', str(source)],
                           check=True, capture_output=True)
            probe = subprocess.run(['ffprobe', '-v', 'error', '-select_streams', 'v',
                                    '-show_packets', '-of', 'json', str(source)],
                                   check=True, capture_output=True, text=True)
            packet = json.loads(probe.stdout)['packets'][20]
            original = bytearray(source.read_bytes())
            start, size = int(packet['pos']), int(packet['size'])
            original[start:start + size] = bytes([255]) * size
            source.write_bytes(original)
            fixed = media_repair.repair_source(source, root / 'cache')
            report = json.loads((fixed.parent / 'repair.json').read_text('utf-8'))
            self.assertEqual(report['mode'], 'software')
            self.assertEqual(len(report['attempts']), 3)
            self.assertEqual(source.read_bytes(), original)
            self.assertTrue(pipeline._verify_video_decode(fixed))
            # Packet-copy muxing can succeed while carrying broken video into
            # the final upload. Exercise recovery after that final decode fails.
            pipeline.extract_audio(source, root / 'vocals.wav')
            pipeline.remux_video(source, root / 'vocals.wav', root / 'final.mp4')
            self.assertTrue(pipeline._verify_video_decode(root / 'final.mp4'))
            signature = pipeline._probe_stream_signature(root / 'final.mp4')
            self.assertEqual(next(s for s in signature if s['codec_type'] == 'audio')['codec_name'], 'aac')

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_real_mov_concat_does_not_shift_picture_by_aac_priming(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source.mov'
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                            'color=size=64x64:rate=30:duration=1', '-f', 'lavfi', '-i',
                            'sine=frequency=440:duration=1.015', '-c:v', 'libx264', '-bf', '2',
                            '-video_track_timescale', '30', '-c:a', 'aac', str(source)],
                           check=True, capture_output=True)
            signatures = [pipeline._probe_stream_signature(source)] * 4
            self.assertTrue(pipeline._run_concat_copy(
                [source] * 4, root / 'merged.mp4', root / 'concat.txt', [1] * 4))
            signature = pipeline._probe_stream_signature(root / 'merged.mp4')
            video = pipeline._video_signature(signature)
            audio = next(s for s in signature if s['codec_type'] == 'audio')
            self.assertAlmostEqual(float(video['start_time']), 0, delta=.001)
            self.assertAlmostEqual(float(audio['start_time']), 0, delta=.001)
            self.assertTrue(pipeline._verify_merge(root / 'merged.mp4', signatures))

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg')
    def test_software_rebuild_is_verified_and_cached_and_invalidates_on_change(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source.mov'
            subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                            'color=size=64x64:rate=30:duration=1', '-f', 'lavfi', '-i',
                            'sine=frequency=440:duration=1.015', '-c:v', 'libx264',
                            '-video_track_timescale', '30', '-c:a', 'aac', str(source)],
                           check=True, capture_output=True)
            original = source.read_bytes()
            repaired = media_repair.repair_source(source, root / 'cache', canonical=True)
            self.assertEqual(source.read_bytes(), original)
            self.assertTrue(pipeline._verify_video_decode(repaired))
            with patch.object(media_repair, 'run_ffmpeg') as run:
                self.assertEqual(media_repair.repair_source(source, root / 'cache', canonical=True), repaired)
                run.assert_not_called()
            source.touch()
            changed = media_repair.repair_source(source, root / 'cache', canonical=True)
            self.assertNotEqual(changed, repaired)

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
            pipeline._run_ffmpeg(args)
            self.assertTrue(pipeline._verify_video_decode(output))
            self.assertEqual(source.read_bytes(), data)
            self.assertAlmostEqual(pipeline.input_duration(['-i', str(output)]), 3, delta=.25)


if __name__ == '__main__':
    unittest.main()


