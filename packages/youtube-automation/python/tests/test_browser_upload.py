import io
import json
import sqlite3
import sys
import tempfile
import unittest
import os
import subprocess
import threading
import time
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import web_service
import upload_to_youtube as pipeline
from windows_job import ProcessJob


class BrowserUploadTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.store = web_service.Store(self.root / 'data')

    def test_download_media_and_upload_overlap_then_episode_reacquires_media(self):
        app = self.root / 'app'
        app.mkdir()
        (app / 'upload_to_youtube.py').write_text("""
import sys,time
from pathlib import Path
root = Path.cwd()
def switch(stage):
    print('DRAMAVOX_STAGE ' + stage, flush=True)
    assert sys.stdin.readline().strip() == 'ready'
def wait(name):
    for _ in range(400):
        if (root / name).exists(): return
        time.sleep(.05)
    raise RuntimeError(name)
assert '--coordinate-stages' in sys.argv
task = Path(sys.argv[1]).stem
if task == 'A':
    switch('upload')
    (root/'uploading-A').touch()
    wait('downloading-C')
    switch('media')
    assert (root/'media-B-done').exists()
    (root/'media-A2').touch()
elif task == 'B':
    (root/'media-B').touch()
    wait('continue')
    (root/'media-B-done').touch()
    switch('upload')
""", encoding='utf-8')
        worker = web_service.Worker(self.store, poll_seconds=.05)
        def download(task):
            name = task['payload']['resourceName']
            if name == 'C':
                (self.root / 'downloading-C').touch()
                self.assertTrue(release.wait(15))
            path = self.root / (name + '.mp4')
            path.write_bytes(b'fixture')
            return path
        def create(name):
            return self.store.create(dict(resourceName=name, shareText='https://pan.baidu.com/s/test'))['id']
        def until(condition):
            deadline = time.monotonic() + 10
            while not condition() and time.monotonic() < deadline:
                time.sleep(.05)
            self.assertTrue(condition())
        worker.download = download
        release = threading.Event()
        with patch.object(web_service, 'ROOT', self.root), patch.object(web_service, 'test_authorization', return_value={'status':'valid'}):
            a = create('A')
            thread = threading.Thread(target=worker.loop)
            thread.start()
            try:
                until(lambda: (self.root/'uploading-A').exists())
                b = create('B')
                until(lambda: (self.root/'media-B').exists())
                c = create('C')
                until(lambda: self.store.get(a)['progress']['stage'] == 'waiting_resources')
                self.assertEqual(self.store.get(c)['status'], 'downloading')
                self.assertFalse((self.root/'media-A2').exists())
                (self.root/'continue').touch()
                release.set()
                until(lambda: all(self.store.get(key)['status'] == 'completed' for key in (a,b,c)))
                self.assertTrue((self.root/'media-A2').exists())
            finally:
                release.set()
                (self.root/'continue').touch()
                worker.shutdown()
                thread.join(5)

    def test_account_categories_and_task_routing(self):
        browser = self.store.save_account('浏览器频道', upload_method='browser')
        api = self.store.save_account('API频道')
        base = dict(resourceName='test', shareText='https://pan.baidu.com/s/test')
        self.assertEqual(self.store.account('default')['uploadMethod'], 'api')
        self.assertEqual(self.store.accounts()[-1]['uploadMethod'], 'api')
        task = self.store.create(dict(base, accountId=browser['id'], uploadMethod='browser'))
        self.assertEqual(task['payload']['uploadMethod'], 'browser')
        self.assertFalse(self.store.account_token_path(browser['id']).exists())
        for values in (dict(accountId=browser['id'], uploadMethod='api'),
                       dict(accountId=api['id'], uploadMethod='browser'),
                       dict(accountId=api['id'], uploadMethod='bad')):
            with self.assertRaises(ValueError):
                self.store.create(dict(base, **values))
        self.store.save_account('新名称', browser['id'])
        self.assertEqual(self.store.account(browser['id'])['uploadMethod'], 'browser')

    def test_legacy_accounts_migrate_to_api(self):
        directory = self.root / 'legacy'
        directory.mkdir()
        with sqlite3.connect(directory / 'queue.sqlite3') as db:
            db.execute('CREATE TABLE youtube_accounts(id TEXT PRIMARY KEY,name TEXT,created TEXT)')
            db.execute("INSERT INTO youtube_accounts VALUES ('default','原账号','2026')")
        db.close()
        self.assertEqual(web_service.Store(directory).account('default')['uploadMethod'], 'api')

    def test_pause_delegates_to_running_worker_and_stops_its_process(self):
        task = self.store.create(dict(resourceName='pause-test', shareText='https://pan.baidu.com/s/test', noUpload=True))
        self.store.update(task['id'], status='processing', progress={'stage': 'separating', 'percent': 20})
        parent = web_service.Worker(self.store)
        child = web_service.Worker(self.store)
        child.current_id = task['id']
        process = subprocess.Popen([sys.executable, '-c', 'import time; time.sleep(60)'],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=os.name != 'nt',
            creationflags=(subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW) if os.name == 'nt' else 0)
        child.process = process
        child.job = ProcessJob()
        child.job.assign(process)
        parent.children[task['id']] = (child, threading.current_thread())
        try:
            result = parent.control(task['id'], 'pause')
            self.assertEqual(result['status'], 'paused')
            self.assertTrue(child.current_abort.is_set())
            process.wait(timeout=5)
            self.assertEqual(self.store.get(task['id'])['status'], 'paused')
        finally:
            child.job.close() if child.job else None
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)

    def test_browser_preflight_marks_task_processing_before_requesting_desktop_check(self):
        account = self.store.save_account('频道', upload_method='browser')
        task = self.store.create(dict(resourceName='test', shareText='https://pan.baidu.com/s/test',
                                      accountId=account['id'], uploadMethod='browser'))
        worker = web_service.Worker(self.store)
        observed = []
        def check(current):
            saved = self.store.get(current['id'])
            observed.append((saved['status'], saved['progress']['stage']))
            self.store.update(current['id'], status='paused')
        with patch.object(worker, 'check_browser_credentials', side_effect=check), \
                patch.object(worker, 'download', side_effect=AssertionError('paused tasks must not download')):
            worker.execute(task)
        self.assertEqual(observed, [('processing', 'authorizing')])
        self.assertEqual(self.store.get(task['id'])['status'], 'paused')

    def test_browser_pipeline_bypasses_oauth_and_checkpoints_uploaded_video(self):
        source = self.root / 'source.mp4'
        source.write_bytes(b'test')
        output = self.root / 'output.mp4'
        output.write_bytes(b'test')
        args = pipeline.parse_args([str(source), '--browser-upload', '--upload-log', str(self.root / 'uploaded.json')])
        args.title = '测试视频'
        with patch.object(pipeline, 'find_client_secret', side_effect=AssertionError('must not use OAuth')):
            self.assertIsNone(pipeline._get_youtube_service(args, self.root))
        response = io.StringIO(json.dumps({'value': {'videoId': 'abcdefghijk'}}) + '\n')
        stdout = io.StringIO()
        with patch('sys.stdin', response), patch('sys.stdout', stdout), \
                patch.object(pipeline, 'extract_thumbnail_frame', side_effect=AssertionError('no API thumbnail')):
            self.assertTrue(pipeline._upload_processed_video(None, source, output, source, '测试视频', args, self.root, self.root))
        request = next(line for line in stdout.getvalue().splitlines() if line.startswith('DRAMAVOX_BROWSER_UPLOAD '))
        self.assertEqual(json.loads(request.split(' ', 1)[1])['file'], str(output.resolve()))
        self.assertEqual(pipeline.load_uploaded_log(self.root / 'uploaded.json')[pipeline.compute_input_hash(source)], 'abcdefghijk')


if __name__ == '__main__':
    unittest.main()
