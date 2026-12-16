import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from media_probe import probe_timeout, run_probe
from pipeline_events import PipelineStopped
from pipeline_failure import describe_failure
import upload_to_youtube as pipeline


class MediaProbeTests(unittest.TestCase):
    def test_budgets_scale_and_are_bounded(self):
        self.assertEqual(probe_timeout(), 30)
        self.assertEqual(probe_timeout(10 * 1024**2, 60, 1800, 2), 30)
        self.assertEqual(probe_timeout(1024**3), 128)
        self.assertEqual(probe_timeout(duration=7200), 120)
        self.assertEqual(probe_timeout(frames=500000), 100)
        self.assertEqual(probe_timeout(episode_count=100), 200)
        self.assertEqual(probe_timeout(10**15), 900)
        self.assertEqual(probe_timeout(duration='N/A', frames='NaN'), 30)

    def test_slow_disk_retries_once_with_double_budget(self):
        command = ['ffprobe', 'episode.mp4']
        result = subprocess.CompletedProcess(command, 0, stdout='ok')
        with patch('media_probe.subprocess.run', side_effect=[subprocess.TimeoutExpired(command, 30), result]) as run:
            self.assertIs(run_probe(command, 'episode.mp4'), result)
        self.assertEqual([call.kwargs['timeout'] for call in run.call_args_list], [30, 60])

    def test_exhausted_timeout_is_local_media_failure(self):
        command = ['ffprobe', 'episode.mp4']
        with patch('media_probe.subprocess.run', side_effect=subprocess.TimeoutExpired(command, 30)) as run:
            with self.assertRaises(RuntimeError) as raised:
                run_probe(command, 'episode.mp4', duration=600000)
        self.assertEqual([call.kwargs['timeout'] for call in run.call_args_list], [900, 1800])
        self.assertEqual(describe_failure(raised.exception)['code'], 'MEDIA_PROBE_TIMEOUT')

    def test_failed_probe_distinguishes_missing_file_from_decoder_error(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / '第38集.mp4'
            command = ['ffprobe', str(source)]
            error = subprocess.CalledProcessError(1, command, stderr='Invalid data')
            with patch('media_probe.subprocess.run', side_effect=error):
                with self.assertRaisesRegex(RuntimeError, '找不到视频文件.*第38集'):
                    run_probe(command, source)
                source.write_bytes(b'broken')
                with self.assertRaises(subprocess.CalledProcessError) as raised:
                    run_probe(command, source)
                self.assertEqual(raised.exception.stderr, 'Invalid data')

    def test_changing_file_never_passes_or_retries(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory) / 'video.mp4'
            source.write_bytes(b'partial')
            def write_more(*args, **kwargs):
                source.write_bytes(b'changed video')
                return subprocess.CompletedProcess(args[0], 0)
            with patch('media_probe.subprocess.run', side_effect=write_more) as run:
                with self.assertRaisesRegex(RuntimeError, 'MEDIA_INPUT_CHANGED'):
                    run_probe(['ffprobe', str(source)], source)
            self.assertEqual(run.call_count, 1)

    def test_stop_before_retry_is_not_a_media_error(self):
        with patch('media_probe.ensure_running', side_effect=[None, PipelineStopped('stop')]), patch(
                'media_probe.subprocess.run', side_effect=subprocess.TimeoutExpired(['ffprobe'], 30)) as run:
            with self.assertRaises(PipelineStopped):
                run_probe(['ffprobe'], 'episode.mp4')
        self.assertEqual(run.call_count, 1)

    def test_reported_duration_reconciliation_uses_large_file_budget(self):
        video = dict(r_frame_rate='30/1', nb_frames='216000', duration='7201')
        with patch('media_probe.subprocess.run', return_value=subprocess.CompletedProcess([], 1, stdout='', stderr='')) as run:
            pipeline._reconcile_video_duration(Path('large.mp4'), video, episode_count=100)
        self.assertEqual(run.call_args.kwargs['timeout'], 200)
        self.assertEqual(video['duration'], '7201')  # A failed check cannot alter metadata.

    def test_stream_probe_reads_file_size_and_merge_passes_total_episode_count(self):
        video = dict(codec_type='video', r_frame_rate='30/1', nb_frames='30', duration='1')
        audio = dict(codec_type='audio', duration='1')
        data = json.dumps(dict(streams=[video, audio], format=dict(duration='1')))
        with patch.object(pipeline.shutil, 'which', return_value='ffprobe'), patch(
                'media_probe._identity', return_value=(1024**3, 1)), patch(
                'media_probe.subprocess.run', return_value=subprocess.CompletedProcess([], 0, stdout=data)) as run:
            pipeline._probe_stream_signature(Path('large.mp4'))
        self.assertEqual(run.call_args.kwargs['timeout'], 128)
        with patch.object(pipeline, '_probe_stream_signature', return_value=[{**video, 'duration': '100'},
                {**audio, 'duration': '100'}]) as probe, patch.object(pipeline, '_verify_video_decode', return_value=True), patch.object(
                pipeline, '_verify_frame_timeline', return_value=True):
            self.assertTrue(pipeline._verify_merge(Path('merged.mp4'), [[video, audio]] * 100))
        self.assertEqual(probe.call_args.kwargs['episode_count'], 100)

    def test_legacy_ffprobe_timeout_is_reclassified_in_saved_task(self):
        from web_service import Store
        detail = str(subprocess.TimeoutExpired(['ffprobe', '-show_packets', r'D:\video.partial.mp4'], 30))
        self.assertEqual(describe_failure(detail, 'merging')['code'], 'MEDIA_PROBE_TIMEOUT')
        self.assertEqual(describe_failure('ProxyError: timed out')['code'], 'NETWORK_ERROR')
        row = dict(status='failed', error='无法连接 Google', payload='{}', result=None, timings=None,
                   progress=json.dumps({'stage': 'merging', 'failure': {
                       'code': 'NETWORK_ERROR', 'detail': detail, 'exitCode': 1}}), logs=detail)
        decoded = Store.decode(row)
        self.assertEqual(decoded['progress']['failure']['code'], 'MEDIA_PROBE_TIMEOUT')
        self.assertEqual(decoded['progress']['failure']['exitCode'], 1)


if __name__ == '__main__':
    unittest.main()
