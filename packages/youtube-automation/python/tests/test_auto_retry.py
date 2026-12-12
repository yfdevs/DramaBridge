import json
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch
from urllib.error import URLError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import web_service as service
import upload_to_youtube as pipeline
from pipeline_failure import PipelineFailure, can_retry_task, describe_failure


class AutoRetryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.clock = datetime.now(timezone.utc)
        for replacement in (patch.object(service, 'ROOT', self.root),
                            patch.object(service, 'now', lambda: self.clock.isoformat())):
            replacement.start()
            self.addCleanup(replacement.stop)
        self.store = service.Store(self.root / 'data')
        self.worker = service.Worker(self.store, poll_seconds=0)
        self.source = self.root / 'episode.mp4'
        self.source.write_bytes(b'video')

    def create(self, name='test', **fields):
        return self.store.create(dict(resourceName=name, shareText='https://pan.baidu.com/s/test', **fields))['id']

    def test_five_retries_after_initial_try_share_one_budget_and_manual_retry_resets_it(self):
        key = self.create()
        self.store.update(key, local_path=str(self.source))
        offline = {'status': 'error', 'message': '无法连接 Google，请检查网络'}
        with patch.object(service, 'test_authorization', return_value=offline) as check:
            for index in range(1, 6):
                self.worker.execute(self.store.claim())
                current = self.store.get(key)
                self.assertEqual((current['status'], current['auto_retry_count']), ('queued', index))
                self.assertIsNone(current['error'])
                self.assertEqual(current['progress']['retryLimit'], 5)
                self.assertEqual(current['progress']['stage'], 'waiting_retry')
                self.assertEqual(current['retry_at'], (self.clock + timedelta(seconds=10)).isoformat())
                self.assertIn(f'10 秒后自动重试（{index}/5）', current['logs'])
                self.clock += timedelta(seconds=9)
                self.assertIsNone(self.store.claim())
                self.clock += timedelta(seconds=1)
            self.worker.execute(self.store.claim())
            self.assertEqual(check.call_count, 6)
        failed = self.store.get(key)
        self.assertEqual(failed['status'], 'failed')
        self.assertEqual(failed['auto_retry_count'], 5)
        self.assertIsNone(failed['retry_at'])
        self.assertEqual(failed['progress']['failure']['code'], 'NETWORK_ERROR')
        self.assertIn('已自动重试 5 次', failed['logs'])
        self.assertIsNone(self.store.claim())
        retried = self.worker.control(key, 'retry')
        self.assertEqual(retried['auto_retry_count'], 0)
        self.assertIsNone(retried['progress'])
        self.assertEqual(retried['local_path'], str(self.source))

    def test_backoff_frees_slots_survives_restart_and_allows_pause_and_cancel(self):
        key = self.create(noUpload=True)
        self.worker.download = Mock(side_effect=URLError('connection lost'))
        self.worker.execute(self.store.claim())
        self.assertEqual(self.worker.download_gate.available, self.worker.download_gate.capacity)
        deadline = self.store.get(key)['retry_at']
        later = self.create('other', noUpload=True)
        store = service.Store(self.root / 'data')
        store.recover()
        self.assertEqual(store.get(key)['retry_at'], deadline)
        self.assertEqual(store.claim()['id'], later)
        store.update(later, status='completed')
        self.assertIsNone(store.claim())
        worker = service.Worker(store)
        worker.control(key, 'pause')
        self.clock += timedelta(seconds=30)
        self.assertIsNone(store.claim())
        self.assertEqual(worker.control(key, 'resume')['auto_retry_count'], 1)
        worker.control(key, 'cancel')
        self.assertIsNone(store.get(key)['retry_at'])
        store.recover()
        self.assertIsNone(store.claim())

    def test_network_failure_resumes_original_download_and_pipeline(self):
        key = self.create(noUpload=True)
        responses = iter([
            {'status': 'failed', 'taskId': 'original', 'error': {'message': 'ECONNRESET'}},
            {'status': 'failed', 'error': {'message': 'ECONNRESET'}},
            {'status': 'failed', 'error': {'message': 'ECONNRESET'}},
            {'status': 'queued'},
            {'status': 'running'},
            {'status': 'completed', 'result': {'localPath': str(self.source)}},
        ])
        client = Mock()
        client.call.side_effect = responses
        worker = service.Worker(self.store, lambda base: client, poll_seconds=0)
        worker.run_pipeline = Mock()
        worker.execute(self.store.claim())
        self.assertEqual(self.store.get(key)['remote_id'], 'original')
        self.clock += timedelta(seconds=10)
        worker.execute(self.store.claim())
        self.assertEqual(self.store.get(key)['status'], 'completed')
        paths = [call.args[0] for call in client.call.call_args_list]
        self.assertEqual(paths.count('/baidu-netdisk/downloads'), 1)
        self.assertEqual(paths.count('/baidu-netdisk/downloads/original/retry'), 1)
        self.assertFalse(any(path.endswith('/resume') for path in paths))
        self.assertEqual(worker.run_pipeline.call_args.args[1], self.source)

    def test_lost_desktop_status_reply_rechecks_same_download_after_ten_seconds(self):
        key = self.create(noUpload=True)
        client = Mock()
        client.call.side_effect = [
            {'status': 'running', 'taskId': 'original'},
            RuntimeError('[NETDISK_BRIDGE_TIMEOUT] 查询下载进度时，桌面端在 35 秒内未返回结果'),
            {'status': 'running'},
            {'status': 'running'},
            {'status': 'completed', 'result': {'localPath': str(self.source)}},
        ]
        worker = service.Worker(self.store, lambda base: client, poll_seconds=0)
        worker.run_pipeline = Mock()
        worker.execute(self.store.claim())
        waiting = self.store.get(key)
        self.assertEqual(waiting['progress']['message'], '本机网盘响应超时')
        self.assertEqual(waiting['remote_id'], 'original')
        self.assertEqual(waiting['retry_at'], (self.clock + timedelta(seconds=10)).isoformat())
        self.clock += timedelta(seconds=10)
        worker.execute(self.store.claim())
        self.assertEqual(self.store.get(key)['status'], 'completed')
        self.assertEqual([call.args[0] for call in client.call.call_args_list],
                         ['/baidu-netdisk/downloads'] + ['/baidu-netdisk/downloads/original'] * 4)
        worker.run_pipeline.assert_called_once()

    def test_saved_download_timeout_gets_an_explanation_without_restarting_the_task(self):
        key = self.create(noUpload=True)
        detail = 'RuntimeError: 桌面桥接请求超时，请检查 DramaBridge 服务'
        self.store.update(key, status='failed', error='操作等待超时', progress={
            'stage': 'downloading', 'failure': {'code': 'OPERATION_TIMEOUT', 'detail': detail}})
        saved = self.store.get(key)
        self.assertEqual(saved['error'], '本机网盘响应超时')
        self.assertEqual(saved['progress']['failure']['code'], 'NETDISK_BRIDGE_TIMEOUT')
        self.assertIn(detail, saved['progress']['failure']['detail'])
        self.assertIsNone(self.store.claim())

    def test_temporary_failure_then_permanent_error_stops_immediately(self):
        key = self.create(noUpload=True)
        client = Mock()
        client.call.side_effect = [
            {'taskId': 'old', 'status': 'running'},
            ConnectionResetError('connection reset'),
            {'status': 'failed', 'error': {'message': '百度网盘账号登录已过期'}},
            {'status': 'failed', 'error': {'message': '百度网盘账号登录已过期'}},
        ]
        worker = service.Worker(self.store, lambda base: client, poll_seconds=0)
        worker.execute(self.store.claim())
        self.clock += timedelta(seconds=10)
        worker.execute(self.store.claim())
        failed = self.store.get(key)
        self.assertEqual(failed['status'], 'failed')
        self.assertEqual(failed['progress']['failure']['code'], 'NETDISK_LOGIN_REQUIRED')
        self.assertEqual(failed['auto_retry_count'], 1)
        self.assertFalse(any(call.args[0].endswith('/retry') for call in client.call.call_args_list))

    def test_real_child_failure_reuses_material_and_keeps_completed_episodes(self):
        key = self.create(mode='episodes')
        self.store.update(key, local_path=str(self.source))
        (self.root / 'app').mkdir()
        (self.root / 'app' / 'upload_to_youtube.py').write_text("""
import json, sys
from pathlib import Path
print('DRAMAVOX_STAGE upload', flush=True)
assert sys.stdin.readline().strip() == 'ready'
if not Path('attempt').exists():
    Path('attempt').touch()
    for index in (1, 2):
        print('DRAMAVOX_EVENT ' + json.dumps(dict(stage='uploading', episodeIndex=index,
            episodeCount=2, episodeStatus='completed' if index == 1 else 'uploading', percent=50,
            **({'videoUrl': 'https://youtu.be/abcdefghijk'} if index == 1 else {}))), flush=True)
    raise ConnectionResetError('connection reset')
print('DRAMAVOX_EVENT ' + json.dumps(dict(stage='uploading', episodeIndex=2, episodeCount=2,
                                         episodeStatus='completed', percent=100)), flush=True)
""", encoding='utf-8')
        with patch.object(service, 'test_authorization', return_value={'status': 'valid'}), \
                patch.object(self.worker, 'download') as download:
            self.worker.execute(self.store.claim())
            waiting = self.store.get(key)
            self.assertEqual(waiting['status'], 'queued')
            self.assertEqual(waiting['progress']['retryStage'], 'uploading')
            self.assertEqual(waiting['progress']['episodeIndex'], 2)
            self.assertEqual(waiting['result']['completedEpisodes'], 1)
            self.assertEqual(waiting['result']['episodes'][1]['status'], 'queued')
            self.assertEqual(self.worker.upload_gate.available, self.worker.upload_gate.capacity)
            self.clock += timedelta(seconds=10)
            self.worker.execute(self.store.claim())
            download.assert_not_called()
        final = self.store.get(key)
        self.assertEqual(final['status'], 'completed')
        self.assertEqual(final['result']['completedEpisodes'], 2)
        self.assertEqual(final['result']['videoUrls'], ['https://youtu.be/abcdefghijk'])

    def test_only_recoverable_network_failures_retry(self):
        for stage, message, method, expected in (
            ('downloading', 'Runtime.evaluate 超时', 'api', True),
            ('downloading', '网络异常', 'api', True),
            ('downloading', '[BAIDU_NETDISK_RISK_CONTROL] 百度网盘 HTTP 429', 'api', False),
            ('downloading', '[BAIDU_NETDISK_IDENTITY_VERIFICATION] 网络错误', 'api', False),
            ('downloading', '[download-task-failed] 网络请求失败', 'api', True),
            ('downloading', '保存分享到网盘失败：已自动重试5次，回查目标目录仍未发现素材；最后请求错误=HTTP 503', 'api', False),
            ('downloading', '百度网盘 CDP 连接失败', 'api', True),
            ('downloading', '百度网盘云端空间不足', 'api', False),
            ('downloading', '分享链接不可用：已删除', 'api', False),
            ('downloading', '[download-task-status-unavailable] 客户端无响应', 'api', False),
            ('authorizing', 'invalid_grant', 'api', False),
            ('authorizing', 'Google 令牌服务返回 HTTP 403', 'api', False),
            ('authorizing', 'page.goto: net::ERR_NETWORK_CHANGED', 'browser', True),
            ('authorizing', '浏览器登录已失效', 'browser', False),
            ('uploading', 'HTTP 429 rateLimitExceeded', 'api', True),
            ('uploading', 'HTTP 429 Video uploads per day', 'api', False),
            ('uploading', 'HTTP 503', 'api', True),
            ('uploading', 'HTTP 403 insufficientPermissions', 'api', False),
            ('uploading', 'SSLError: CERTIFICATE_VERIFY_FAILED', 'api', False),
            ('uploading', 'TimeoutError: The read operation timed out', 'api', True),
            ('uploading', '[BROWSER_NETWORK_ERROR] page.goto: net::ERR_CONNECTION_RESET', 'browser', True),
            ('uploading', 'connection reset', 'browser', False),
            ('uploading', '网页上传结果待核对', 'browser', False),
            ('uploading', 'locator.click: Timeout 30000ms exceeded', 'browser', False),
            ('uploading', '上传会话无法恢复', 'api', False),
            ('loading_model', 'ConnectionResetError: connection reset', 'api', True),
            ('loading_model', 'No module named demucs', 'api', False),
            ('merging', 'TimeoutError: local worker', 'api', False),
            ('validating', '解码校验失败', 'api', False),
            ('separating', 'out of memory', 'api', False),
        ):
            with self.subTest(stage=stage, message=message):
                self.assertEqual(can_retry_task(describe_failure(message, stage), method), expected)

    def test_queue_managed_upload_rechecks_lost_final_result_without_resending(self):
        from googleapiclient.http import HttpRequest
        from httplib2 import Response
        checkpoint = self.root / 'session.json'
        calls = []
        def send(uri, method='GET', body=None, headers=None, **kwargs):
            calls.append((method, body))
            if len(calls) == 1:
                return Response({'status': '200', 'location': 'https://example.test/session'}), b''
            if len(calls) == 2:
                raise ConnectionResetError('connection reset')
            if len(calls) == 3:
                return Response({'status': '503'}), b''
            return Response({'status': '200'}), b'{"id":"saved-video"}'
        def insert(**kwargs):
            return HttpRequest(SimpleNamespace(request=send), lambda response, content: json.loads(content),
                'https://example.test/upload', method='POST', body=json.dumps(kwargs['body']),
                headers={'content-type': 'application/json'}, resumable=kwargs['media_body'])
        youtube = SimpleNamespace(videos=lambda: SimpleNamespace(insert=insert))
        def upload():
            return pipeline.upload_video(youtube, self.source, 'title', '', [], 'private',
                                         checkpoint_path=checkpoint, queue_managed=True)
        for count, code in [(2, 'NETWORK_ERROR'), (3, 'UPLOAD_SESSION_UNAVAILABLE')]:
            with self.assertRaises(PipelineFailure) as caught:
                upload()
            self.assertEqual(caught.exception.failure['code'], code)
            self.assertTrue(can_retry_task(caught.exception.failure, 'api'))
            self.assertTrue(json.loads(checkpoint.read_text())['completion_pending'])
            self.assertEqual(len(calls), count)
        self.assertEqual(upload()[0], 'saved-video')
        self.assertEqual([method for method, _ in calls], ['POST', 'PUT', 'PUT', 'PUT'])
        self.assertEqual([body for _, body in calls[2:]], [b'', b''])


if __name__ == '__main__':
    unittest.main()
