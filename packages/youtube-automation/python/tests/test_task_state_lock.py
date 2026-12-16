import io
import os
import sqlite3
import sys
import subprocess
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import MagicMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import pipeline_events as events
import web_service
from pipeline_failure import describe_failure, can_retry_task
from upload_to_youtube import _UploadCheckpointTransport
from web_service import Store


class TaskStateLockTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.store = Store(self.root / 'data')
        task = self.store.create(dict(resourceName='upload', shareText='https://pan.baidu.com/s/test', noUpload=True))
        self.task_id = task['id']
        self.store.update(self.task_id, status='uploading')
        self.enterContext(patch.dict(os.environ, DRAMAVOX_TASK_DB=str(self.store.path),
                                     DRAMAVOX_TASK_ID=self.task_id))
        self.http = Mock()
        self.http.request.return_value = (MagicMock(status=308), b'')
        self.checkpoint = self.root / 'upload.json'
        self.transport = _UploadCheckpointTransport(self.http, self.checkpoint, {'uri': 'session'})

    def lock(self):
        db = sqlite3.connect(self.store.path)
        self.addCleanup(db.close)
        db.execute('PRAGMA locking_mode=EXCLUSIVE')
        db.execute('BEGIN EXCLUSIVE')
        return db

    def send(self):
        self.transport.request('session', 'PUT', headers={'Content-Range': 'bytes 0-1/4'})

    def child_script(self, body):
        app = self.root / 'app'
        app.mkdir()
        (app / 'upload_to_youtube.py').write_text(f"""
import sys, os, sqlite3, subprocess
from pathlib import Path
sys.path.insert(0, {str(Path(events.__file__).parent)!r})
import pipeline_events as events
assert 'DRAMAVOX_TASK_DB' not in os.environ
assert os.environ['DRAMAVOX_TASK_CONTROL'] == 'stdio'
def forbidden(*args, **kwargs):
    raise AssertionError('pipeline opened SQLite')
sqlite3.connect = forbidden
{body}
""", encoding='utf-8')
        self.enterContext(patch.object(web_service, 'ROOT', self.root))

    def test_parallel_pipelines_use_supervisor_for_every_check(self):
        self.child_script("""
events.emit('preparing')
print('DRAMAVOX_STAGE upload', flush=True)
assert sys.stdin.readline().strip() == 'ready'
for i in range(100):
    events.ensure_running()
    if i % 20 == 0:
        events.emit('uploading', i)
Path(os.environ['DRAMAVOX_TASK_ID']).touch()
""")
        ids = [self.task_id]
        for i in range(5):
            ids.append(self.store.create(dict(resourceName=str(i), shareText='https://pan.baidu.com/s/test',
                                              noUpload=True))['id'])

        def run(task_id):
            worker = web_service.Worker(self.store)
            try:
                worker.run_pipeline(self.store.get(task_id), self.root)
            finally:
                worker.release_stage()

        with ThreadPoolExecutor(max_workers=6) as pool:
            list(pool.map(run, ids))
        for task_id in ids:
            self.assertTrue((self.root / task_id).exists())
            saved = self.store.get(task_id)
            self.assertEqual(saved['progress']['percent'], 80)
            self.assertNotIn(events.STATE_CHECK, saved['logs'])

    def test_commit_between_checks_stops_next_request(self):
        self.child_script("""
events.ensure_running()
Path('approved').touch()
print('pause-here', flush=True)
events.ensure_running()
Path('sent-after-pause').touch()
""")
        log = self.store.log

        def pause(task_id, line):
            if line.strip() == 'pause-here':
                self.store.action(task_id, 'pause')
            else:
                log(task_id, line)

        with patch.object(self.store, 'log', pause):
            web_service.Worker(self.store).run_pipeline(self.store.get(self.task_id), self.root)
        self.assertTrue((self.root / 'approved').exists())
        self.assertFalse((self.root / 'sent-after-pause').exists())
        self.assertEqual(self.store.get(self.task_id)['status'], 'paused')

    def test_nested_process_inherits_control_pipe_after_partial_output(self):
        self.child_script("""
script = 'import sys; sys.path.insert(0, ' + repr(sys.path[0]) + '); import pipeline_events as e; e.ensure_running()'
print('partial progress', end='', flush=True)
subprocess.run([sys.executable, '-c', script], check=True, timeout=10)
events.ensure_running()
Path('finished').touch()
""")
        web_service.Worker(self.store).run_pipeline(self.store.get(self.task_id), self.root)
        self.assertTrue((self.root / 'finished').exists())

    def test_closed_or_mismatched_pipe_never_allows_upload(self):
        for reply in ('', 'ready\n', 'running another-task\n'):
            with self.subTest(reply=reply), patch.dict(os.environ, DRAMAVOX_TASK_CONTROL='stdio'), \
                    patch('sys.stdin', io.StringIO(reply)), patch('sys.stdout', io.StringIO()), \
                    patch.object(sqlite3, 'connect') as connect, self.assertRaises(events.PipelineStopped):
                self.send()
            connect.assert_not_called()
        self.http.request.assert_not_called()
        self.assertFalse(self.checkpoint.exists())

    def test_real_wal_lock_releases_before_single_chunk_send(self):
        db = self.lock()
        with patch.object(events.time, 'sleep', side_effect=lambda _: db.close()) as wait:
            self.send()
        wait.assert_called_once()
        self.http.request.assert_called_once()
        self.assertTrue(self.checkpoint.exists())

    def test_supervisor_rechecks_pause_after_exclusive_lock_and_releases_snapshot(self):
        writer = self.lock()
        writer.execute("UPDATE tasks SET status='paused' WHERE id=?", (self.task_id,))

        def release(_):
            writer.commit()
            writer.close()

        with self.store.connect() as reader:
            reader.execute('PRAGMA busy_timeout=0')
            reader.execute('PRAGMA query_only=ON')
            with patch.object(events.time, 'sleep', side_effect=release) as wait:
                self.assertEqual(events.read_task_status(reader, self.task_id)[0], 'paused')
            wait.assert_called_once()
            self.store.action(self.task_id, 'resume')
            with self.store.connect() as other:
                other.execute('PRAGMA busy_timeout=0')
                self.assertEqual(other.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone()[0], 0)
            self.assertEqual(events.read_task_status(reader, self.task_id)[0], 'queued')

    def test_pause_committed_during_lock_blocks_chunk(self):
        db = self.lock()
        db.execute("UPDATE tasks SET status='paused' WHERE id=?", (self.task_id,))
        def release(_):
            db.commit()
            db.close()
        with patch.object(events.time, 'sleep', side_effect=release), self.assertRaises(events.PipelineStopped):
            self.send()
        self.http.request.assert_not_called()
        self.assertFalse(self.checkpoint.exists())

    def test_persistent_lock_stops_without_queue_replay(self):
        self.lock()
        with patch.object(events, 'STATE_LOCK_WAIT_SECONDS', .1), self.assertRaises(events.PipelineStopped) as error:
            self.send()
        failure = describe_failure(error.exception, 'uploading')
        self.assertEqual(failure['code'], 'TASK_STATE_BUSY')
        self.assertFalse(can_retry_task(failure, 'api'))
        self.http.request.assert_not_called()

    def test_processes_waiting_on_one_lock_recheck_their_own_task(self):
        ids = [self.task_id]
        for index in range(5):
            task = self.store.create(dict(resourceName=str(index), shareText='https://pan.baidu.com/s/test', noUpload=True))
            self.store.update(task['id'], status='processing')
            ids.append(task['id'])
        db = self.lock()
        db.execute("UPDATE tasks SET status='paused' WHERE id=?", (ids[-1],))
        script = """
import pipeline_events as events
sleep = events.time.sleep
def waiting(delay):
    print('waiting', flush=True)
    events.time.sleep = sleep
    sleep(delay)
events.time.sleep = waiting
try:
    events.ensure_running()
    print('allowed')
except events.PipelineStopped:
    print('stopped')
"""
        children = []
        try:
            for task_id in ids:
                children.append(subprocess.Popen(
                    [sys.executable, '-c', script], cwd=Path(events.__file__).parent,
                    env={**os.environ, 'DRAMAVOX_TASK_ID': task_id}, stdout=subprocess.PIPE, text=True))
            for child in children:
                self.assertEqual(child.stdout.readline().strip(), 'waiting')
            db.commit()
            db.close()
            results = [child.communicate(timeout=8)[0].strip() for child in children]
            self.assertEqual(results, ['allowed'] * 5 + ['stopped'])
        finally:
            for child in children:
                if child.poll() is None:
                    child.kill()
                child.communicate()

    def test_missing_database_is_not_recreated_or_retried(self):
        missing = self.root / 'missing.sqlite3'
        with patch.dict(os.environ, DRAMAVOX_TASK_DB=str(missing)), patch.object(events.time, 'sleep') as wait:
            with self.assertRaises(events.PipelineStopped):
                self.send()
        wait.assert_not_called()
        self.assertFalse(missing.exists())
        self.http.request.assert_not_called()

    def test_inactive_tasks_never_send(self):
        for status in ('cancelled', 'deleted', 'failed', 'completed', 'queued'):
            with self.subTest(status=status), self.store.write() as db:
                db.execute('UPDATE tasks SET status=? WHERE id=?', (status, self.task_id))
            with self.assertRaises(events.PipelineStopped):
                self.send()
        self.http.request.assert_not_called()
