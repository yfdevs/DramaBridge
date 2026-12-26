import json
from pathlib import Path
import sys
import tempfile
import subprocess
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from pipeline_failure import describe_failure, failure_evidence, PipelineFailure
import web_service


class FailureEvidenceTests(unittest.TestCase):
    def test_captured_tool_stderr_is_preserved_in_the_failure(self):
        error = subprocess.CalledProcessError(1, ['ffprobe', 'bad.mp4'], stderr=b'Invalid data found when processing input')
        failure = describe_failure(error, 'probing', 1)
        self.assertEqual(failure['code'], 'MEDIA_INVALID')
        self.assertIn('Invalid data found', failure['detail'])
        self.assertIn('ffprobe', failure['detail'])
        self.assertEqual(describe_failure(FileNotFoundError('missing.exe'))['code'], 'FILE_NOT_FOUND')
    def test_generic_timeouts_are_not_google_network_diagnoses(self):
        for detail in ('Operation timed out', 'TimeoutError: local worker', '等待处理超时'):
            failure = describe_failure(detail, 'merging')
            self.assertEqual(failure['code'], 'OPERATION_TIMEOUT')
            self.assertNotIn('Google', failure['title'] + failure['action'])
        self.assertEqual(describe_failure('ProxyError: timed out')['code'], 'NETWORK_ERROR')
        self.assertNotIn('Google', describe_failure('ProxyError: localhost')['title'])
        self.assertEqual(describe_failure('FileNotFoundError: timeout.mp4')['code'], 'FILE_NOT_FOUND')
        self.assertNotEqual(describe_failure('无法连接 Google，当前结果不能证明授权已失效。')['code'], 'AUTH_INVALID')
        self.assertEqual(describe_failure(subprocess.TimeoutExpired(['ffmpeg', 'video.mp4'], 30))['code'], 'MEDIA_PROCESS_TIMEOUT')

    def test_recovered_logs_and_prior_attempts_cannot_determine_the_final_error(self):
        logs = ('开始 / 恢复任务\ninvalid_grant\n开始 / 恢复任务\nProxyError recovered\n'
                'Traceback (most recent call last):\n  File "worker.py", line 1\nRuntimeError: actual error')
        self.assertEqual(failure_evidence(logs), 'RuntimeError: actual error')
        self.assertEqual(describe_failure(failure_evidence(logs))['code'], 'PROCESS_FAILED')
        self.assertEqual(failure_evidence('invalid_grant recovered\n[完成] 重试\nPermissionError: denied'), 'PermissionError: denied')

    def test_old_network_classification_is_corrected_using_current_evidence(self):
        for detail, code in [('Operation timed out', 'OPERATION_TIMEOUT'),
                             ('PermissionError: denied', 'FILE_ACCESS_DENIED'),
                             ('RuntimeError: unknown', 'PROCESS_FAILED')]:
            row = dict(status='failed', error='无法连接 Google', payload='{}', result=None, timings=None,
                       progress=json.dumps({'stage': 'merging', 'failure': {'code': 'NETWORK_ERROR',
                                           'detail': detail, 'exitCode': 1}}),
                       logs='开始 / 恢复任务\ninvalid_grant\n' + detail)
            failure = web_service.Store.decode(row)['progress']['failure']
            self.assertEqual(failure['code'], code)
            self.assertEqual(failure['detail'], detail)
            self.assertEqual(failure['stage'], 'merging')
            self.assertEqual(failure['exitCode'], 1)

    def test_real_worker_retains_innermost_failed_stage_and_terminal_exception(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'app').mkdir()
            events = [dict(stage='merging', timing='start'), dict(stage='checking_timestamps', timing='start'),
                      dict(stage='checking_timestamps', timing='finish', outcome='failed'),
                      dict(stage='merging', timing='finish', outcome='failed')]
            script = "import sys\nprint('ProxyError recovered',flush=True)\n"
            for event in events:
                script += f"print({'DRAMAVOX_EVENT ' + json.dumps(event)!r},flush=True)\n"
            script += "raise RuntimeError('actual failure')\n"
            (root / 'app' / 'upload_to_youtube.py').write_text(script, encoding='utf-8')
            store = web_service.Store(root / 'data')
            task = store.create({'resourceName': 'test', 'shareText': 'https://pan.baidu.com/s/test',
                                 'mode': 'mute', 'noUpload': True})
            task = store.claim()
            worker = web_service.Worker(store)
            with patch.object(web_service, 'ROOT', root), self.assertRaises(PipelineFailure) as raised:
                worker.run_pipeline(task, root)
            failure = raised.exception.failure
            self.assertEqual(failure['stage'], 'checking_timestamps')
            self.assertEqual(failure['code'], 'PROCESS_FAILED')
            self.assertEqual(failure['detail'], 'RuntimeError: actual failure')


class DeviceAndArchiveFailureTests(unittest.TestCase):
    def test_archive_error_is_not_a_transient_network_failure(self):
        from pipeline_failure import can_retry_task
        detail = '网盘解压失败：剧.zip；errno=31189\n    at async <anonymous>:823:25'
        failure = describe_failure(detail, 'downloading')
        self.assertEqual(failure['code'], 'NETDISK_ARCHIVE_FAILED')
        self.assertFalse(can_retry_task(failure, 'browser'))
        self.assertIn('31189', failure_evidence(detail))
        self.assertEqual(describe_failure('压缩包需要独立的解压密码：剧.zip')['code'], 'NETDISK_ARCHIVE_PASSWORD')
        local = describe_failure('本地解压失败：剧.rar；视频集号重复', 'downloading')
        self.assertEqual(local['code'], 'LOCAL_ARCHIVE_FAILED')
        self.assertFalse(can_retry_task(local, 'browser'))

    def test_gpu_error_takes_precedence_over_secondary_messages(self):
        from pipeline_failure import can_retry_task
        failure = describe_failure('[NVIDIA_ACCELERATION_UNAVAILABLE] cuda: out of memory', 'loading_model')
        self.assertEqual(failure['code'], 'NVIDIA_ACCELERATION_UNAVAILABLE')
        self.assertFalse(can_retry_task(failure, 'api'))


if __name__ == '__main__':
    unittest.main()
