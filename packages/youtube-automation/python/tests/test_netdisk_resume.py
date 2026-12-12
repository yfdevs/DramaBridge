import sys
import tempfile
import threading
import unittest
from pathlib import Path
from urllib.error import URLError

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import web_service as service
from pipeline_failure import describe_failure


class NetdiskResumeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = service.Store(self.root / 'data')
        self.task = self.store.create(dict(resourceName='resume-test', shareText='https://pan.baidu.com/s/test', noUpload=True))
        self.store.update(self.task['id'], remote_id='original', remote_base='http://original/api')
        self.local = self.root / 'episode.mp4'
        self.local.write_bytes(b'material')
        self.calls = []

    def worker(self, states, resume=None, retry=None):
        states = iter(states)
        def call(path, payload=None):
            self.calls.append((path, payload))
            self.assertTrue(path.startswith('/baidu-netdisk/downloads/original'))
            if path.endswith('/resume'):
                return resume() if resume else True
            if path.endswith('/retry'):
                return retry() if retry else {}
            if path.endswith('/pause'):
                return {}
            state = next(states)
            if isinstance(state, dict):
                return state
            return dict(status=state, result={'localPath': str(self.local)} if state == 'completed' else None)
        client = type('Client', (), {'call': staticmethod(call)})()
        return service.Worker(self.store, lambda base: client, poll_seconds=0)

    def test_existing_task_resumes_even_when_legacy_pause_marker_is_missing(self):
        worker = self.worker(['running', 'completed'])
        self.assertEqual(worker.download(self.store.get(self.task['id'])), self.local)
        self.assertEqual([path for path, _ in self.calls], [
            '/baidu-netdisk/downloads/original', '/baidu-netdisk/downloads/original/resume',
            '/baidu-netdisk/downloads/original'])

    def test_pause_timeout_preserves_resume_intent_and_latest_record_is_used(self):
        def lost_response(path, payload):
            raise TimeoutError('pause accepted but response lost')
        client = type('Client', (), {'call': staticmethod(lost_response)})()
        worker = service.Worker(self.store, lambda base: client, poll_seconds=0)
        worker.control(self.task['id'], 'pause')
        self.assertEqual(self.store.get(self.task['id'])['remote_paused'], 1)
        worker.control(self.task['id'], 'resume')
        worker = self.worker(['running', 'completed'])
        stale = self.store.get(self.task['id'])
        stale['remote_paused'] = 0
        self.assertEqual(worker.download(stale), self.local)
        self.assertEqual(self.store.get(self.task['id'])['remote_paused'], 0)

    def test_expired_task_waits_for_retry_to_run_and_retries_racing_resume(self):
        resumes = []
        def resume():
            resumes.append(True)
            if len(resumes) == 1:
                raise RuntimeError('TASK_NOT_RUNNING: attempt just changed')
            return True
        worker = self.worker(['timed_out', 'queued', 'running', 'running', 'completed'], resume)
        task = self.store.get(self.task['id'])
        task['_retry_remote'] = True
        self.store.update(task['id'], remote_paused=1)
        self.assertEqual(worker.download(task), self.local)
        self.assertEqual(len(resumes), 2)
        self.assertEqual(sum(path.endswith('/retry') for path, _ in self.calls), 1)
        self.assertEqual(self.store.get(task['id'])['remote_paused'], 0)

    def test_resume_connection_loss_keeps_intent_for_next_poll(self):
        attempts = []
        def resume():
            attempts.append(True)
            if len(attempts) == 1:
                raise URLError('connection lost')
            return True
        worker = self.worker(['running', 'running', 'completed'], resume)
        self.assertEqual(worker.download(self.store.get(self.task['id'])), self.local)
        self.assertEqual(len(attempts), 2)

    def test_completed_task_does_not_resume_or_resubmit(self):
        worker = self.worker(['completed'])
        self.assertEqual(worker.download(self.store.get(self.task['id'])), self.local)
        self.assertEqual(len(self.calls), 1)

    def test_accepted_retry_does_not_queue_a_redundant_resume_behind_the_transfer(self):
        worker = self.worker(['failed', 'queued', 'running', 'completed'],
                             retry=lambda: {'taskId': 'original', 'attempt': 2, 'status': 'queued'})
        task = self.store.get(self.task['id'])
        task['_retry_remote'] = True
        self.assertEqual(worker.download(task), self.local)
        self.assertEqual(sum(path.endswith('/retry') for path, _ in self.calls), 1)
        self.assertFalse(any(path.endswith('/resume') for path, _ in self.calls))

    def test_retry_still_resumes_an_explicitly_paused_native_transfer(self):
        worker = self.worker(['failed', 'queued', 'running', 'completed'],
                             retry=lambda: {'taskId': 'original', 'attempt': 2, 'status': 'running'})
        self.store.update(self.task['id'], remote_paused=1)
        task = self.store.get(self.task['id'])
        task['_retry_remote'] = True
        self.assertEqual(worker.download(task), self.local)
        self.assertEqual(sum(path.endswith('/resume') for path, _ in self.calls), 1)
        self.assertEqual(self.store.get(self.task['id'])['remote_paused'], 0)

    def test_status_timeout_does_not_pause_or_restart_a_running_download(self):
        worker = self.worker(['running', 'completed'])
        task = self.store.get(self.task['id'])
        task['auto_retry_count'] = 1
        self.assertEqual(worker.download(task), self.local)
        self.assertEqual([payload for _, payload in self.calls], [None, None])

    def test_old_finalizer_cannot_pause_a_resumed_task(self):
        worker = self.worker([])
        paused = self.store.action(self.task['id'], 'pause')
        self.store.action(self.task['id'], 'resume')
        worker.pause_remote(paused)
        self.assertEqual(self.calls, [])

    def test_fast_resume_waits_until_pause_request_finishes(self):
        entered, release, resumed = threading.Event(), threading.Event(), threading.Event()
        def call(path, payload):
            entered.set()
            self.assertTrue(release.wait(3))
            return True
        client = type('Client', (), {'call': staticmethod(call)})()
        worker = service.Worker(self.store, lambda base: client)
        paused = threading.Thread(target=lambda: worker.control(self.task['id'], 'pause'))
        def resume():
            worker.control(self.task['id'], 'resume')
            resumed.set()
        started = threading.Thread(target=resume)
        try:
            paused.start()
            self.assertTrue(entered.wait(3))
            started.start()
            self.assertFalse(resumed.wait(.1))
        finally:
            release.set()
            paused.join(3)
            if started.ident:
                started.join(3)
        self.assertTrue(resumed.is_set())
        self.assertEqual(self.store.get(self.task['id'])['status'], 'queued')
        self.assertEqual(self.store.get(self.task['id'])['remote_paused'], 1)

    def test_missing_client_records_retry_original_api_id_at_most_twice(self):
        missing = dict(status='failed', error={'message': '[download-task-missing] 客户端不存在'})
        worker = self.worker([missing, missing, missing])
        with self.assertRaisesRegex(RuntimeError, '自动恢复2次'):
            worker.download(self.store.get(self.task['id']))
        self.assertEqual(sum(path.endswith('/retry') for path, _ in self.calls), 2)
        self.assertEqual(self.store.get(self.task['id'])['remote_id'], 'original')

    def test_missing_client_record_recovers_without_new_api_task(self):
        worker = self.worker([dict(status='failed', error={'message': '[download-task-missing] 客户端不存在'}),
                              'queued', 'running', 'completed'])
        self.assertEqual(worker.download(self.store.get(self.task['id'])), self.local)
        self.assertEqual(sum(path.endswith('/retry') for path, _ in self.calls), 1)
        self.assertEqual(sum(path.endswith('/resume') for path, _ in self.calls), 1)

    def test_old_attempt_cleanup_does_not_consume_missing_task_recovery_budget(self):
        retries = []
        def retry():
            retries.append(True)
            if len(retries) <= 2:
                raise RuntimeError('TASK_STOPPING: old attempt cleanup')
            return {}
        missing = dict(status='failed', error={'message': '[download-task-missing] 客户端不存在'})
        worker = self.worker([missing, missing, missing, 'running', 'completed'], retry=retry)
        self.assertEqual(worker.download(self.store.get(self.task['id'])), self.local)
        self.assertEqual(len(retries), 3)

    def test_unknown_client_status_is_not_treated_as_proven_absence(self):
        worker = self.worker([dict(status='failed', error={'message': '[download-task-status-unavailable] 客户端无响应'})])
        with self.assertRaisesRegex(RuntimeError, 'status-unavailable'):
            worker.download(self.store.get(self.task['id']))
        self.assertEqual(len(self.calls), 1)
        for marker, code in [('download-task-status-unavailable', 'NETDISK_STATUS_UNAVAILABLE'),
                             ('download-task-missing', 'NETDISK_TASK_MISSING')]:
            self.assertEqual(describe_failure('[' + marker + ']')['code'], code)


if __name__ == '__main__':
    unittest.main()
