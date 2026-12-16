import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import web_service as service
import upload_to_youtube as pipeline


class SchedulingTests(unittest.TestCase):
    def test_configured_stage_limits(self):
        with tempfile.TemporaryDirectory() as folder:
            store = service.Store(Path(folder) / 'data')
            store.save_settings(dict(concurrency=dict(download=2, media=5, separation=3, upload=5)))
            worker = service.Worker(store)
            self.assertEqual((worker.download_gate.capacity, worker.pipeline_gate.capacity,
                              worker.separation_gate.capacity, worker.upload_gate.capacity), (2, 5, 3, 5))
            for key, value in [('download', 6), ('media', 0), ('upload', 1.5), ('media', 6),
                               ('upload', 6), ('separation', 4)]:
                store.save_settings(dict(concurrency={key: value}))
                with self.assertRaises(ValueError):
                    service.Worker(store)

    def until(self, check, timeout=8):
        deadline = time.monotonic() + timeout
        while not check() and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertTrue(check())

    def test_uploads_and_separation_release_media_slots_and_refill_independently(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'app').mkdir()
            (root / 'app' / 'upload_to_youtube.py').write_text('''
import sys,time
from pathlib import Path
root = Path.cwd()
name = Path(sys.argv[1]).stem
stage = name.split('-')[0]
if stage != 'media':
    print('DRAMAVOX_STAGE ' + stage, flush=True)
    assert sys.stdin.readline().strip() == 'ready'
(root / (name + '-entered')).touch()
for _ in range(3000):
    if (root / (stage + '-release')).exists(): break
    time.sleep(.02)
else: raise RuntimeError('release timeout')
''', encoding='utf-8')
            store = service.Store(root / 'data')
            worker = service.Worker(store)
            tasks = []
            # The worker can claim a task before a separate local_path update.
            # Always use the fixture instead of contacting the download service.
            worker.download = lambda task: root / (task['payload']['resourceName'] + '.mp4')
            def create(stage, count):
                for index in range(count):
                    name = f'{stage}-{index}'
                    source = root / (name + '.mp4')
                    source.write_bytes(b'material')
                    task = store.create(dict(resourceName=name, shareText='https://pan.baidu.com/s/test', noUpload=True))
                    tasks.append(task['id'])
            def entered(stage):
                return len(list(root.glob(stage + '-*-entered')))
            with patch.object(service, 'ROOT', root):
                thread = threading.Thread(target=worker.loop)
                thread.start()
                try:
                    create('upload', 4)
                    self.until(lambda: entered('upload') == 3 and len(worker.upload_gate.waiters) == 1)
                    create('separation', 3)
                    self.until(lambda: entered('separation') == 2 and len(worker.separation_gate.waiters) == 1)
                    create('media', 6)
                    self.until(lambda: entered('media') == 5 and len(worker.pipeline_gate.waiters) == 1, timeout=15)
                    # All three stages remain active together, bounded separately.
                    self.assertEqual((entered('upload'), entered('separation'), entered('media')), (3, 2, 5))
                    # Child launch order can differ from submission order.
                    active = next(tasks[i] for i in range(4) if (root / f'upload-{i}-entered').exists())
                    worker.control(active, 'pause')
                    self.until(lambda: entered('upload') == 4)
                    self.assertEqual(store.get(active)['status'], 'paused')
                    for stage in ('upload', 'separation', 'media'):
                        (root / (stage + '-release')).touch()
                    self.until(lambda: all(store.get(task)['status'] == 'completed' for task in tasks if task != active))
                finally:
                    for stage in ('upload', 'separation', 'media'):
                        (root / (stage + '-release')).touch()
                    worker.shutdown()
                    thread.join(5)

    def test_six_tasks_refill_download_slots_while_processing_is_busy(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            store = service.Store(root / 'data')
            tasks = [store.create(dict(resourceName=str(i), shareText='https://pan.baidu.com/s/test', noUpload=True)) for i in range(6)]
            worker = service.Worker(store)
            entered = []
            processing = []
            releases = {str(i): threading.Event() for i in range(6)}
            finish = threading.Event()
            lock = threading.Lock()
            def download(task):
                name = task['payload']['resourceName']
                with lock:
                    entered.append(name)
                releases[name].wait(10)
                path = root / (name + '.mp4')
                path.write_bytes(b'material')
                return path
            def run(task, local):
                processing.append(task['id'])
                finish.wait(10)
            worker.download = download
            worker.run_pipeline = run
            thread = threading.Thread(target=worker.loop)
            thread.start()
            try:
                self.until(lambda: len(entered) == 5)
                time.sleep(.2)
                self.assertEqual(len(entered), 5)
                releases[entered[0]].set()
                self.until(lambda: len(entered) == 6)
                self.until(lambda: len(processing) == 1)
                for event in releases.values():
                    event.set()
                self.until(lambda: len(processing) == 5)
                self.until(lambda: len(entered) == 6)
                finish.set()
                self.until(lambda: all(store.get(t['id'])['status'] == 'completed' for t in tasks))
            finally:
                finish.set()
                for event in releases.values():
                    event.set()
                worker.shutdown()
                thread.join(5)

    def test_resume_with_local_material_and_remote_id_never_waits_for_download(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source = root / 'episode.mp4'
            source.write_bytes(b'material')
            store = service.Store(root / 'data')
            task = store.create(dict(resourceName='resume', shareText='https://pan.baidu.com/s/test', noUpload=True))
            store.update(task['id'], local_path=str(source), remote_id='completed-remote')
            store.action(task['id'], 'pause')
            store.action(task['id'], 'resume')
            claimed = store.claim()
            self.assertEqual(claimed['progress']['stage'], 'preparing')
            worker = service.Worker(store)
            with patch.object(worker, 'download') as download, patch.object(worker, 'run_pipeline') as run:
                worker.execute(claimed)
            download.assert_not_called()
            run.assert_called_once_with(claimed, source)
            self.assertEqual(store.get(task['id'])['status'], 'completed')

    def test_separation_single_slot_and_cancelled_waiter_release(self):
        gate = service.StageSlots(1)
        self.assertTrue(gate.acquire())
        cancelled = threading.Event()
        result = []
        first = threading.Thread(target=lambda: result.append(gate.wait_until(cancelled.is_set)))
        first.start()
        self.until(lambda: len(gate.waiters) == 1)
        self.assertFalse(gate.acquire())
        cancelled.set()
        first.join(2)
        self.assertEqual(result, [False])
        gate.release()
        self.assertTrue(gate.acquire())
        gate.release()

    def test_separation_requests_own_slot_then_returns_media_even_on_failure(self):
        args = type('Args', (), {'fast': False})()
        with patch.object(pipeline, 'request_stage') as request, patch.object(pipeline, 'separate_vocals', side_effect=RuntimeError('failed')):
            with self.assertRaises(RuntimeError):
                pipeline.coordinated_separate_vocals(args, Path('audio.wav'), Path('work'))
        self.assertEqual([call.args[1] for call in request.call_args_list], ['separation', 'media'])

    def test_real_children_share_separation_slot_without_blocking_other_media(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            (root / 'app').mkdir()
            (root / 'app' / 'upload_to_youtube.py').write_text('''
import sys,time
from pathlib import Path
root = Path.cwd()
name = Path(sys.argv[1]).stem
if name.startswith('sep'):
    print('DRAMAVOX_STAGE separation', flush=True)
    assert sys.stdin.readline().strip() == 'ready'
    (root / (name + '-entered')).touch()
    for _ in range(500):
        if (root / 'release').exists(): break
        time.sleep(.02)
    else: raise RuntimeError('release timeout')
    print('DRAMAVOX_STAGE media', flush=True)
    assert sys.stdin.readline().strip() == 'ready'
(root / (name + '-done')).touch()
''', encoding='utf-8')
            store = service.Store(root / 'data')
            def create(name):
                source = root / (name + '.mp4')
                source.write_bytes(b'material')
                task = store.create(dict(resourceName=name, shareText='https://pan.baidu.com/s/test', noUpload=True))
                store.update(task['id'], local_path=str(source))
                return task['id']
            worker = service.Worker(store)
            with patch.object(service, 'ROOT', root):
                a = create('sepA')
                thread = threading.Thread(target=worker.loop)
                thread.start()
                try:
                    self.until(lambda: (root / 'sepA-entered').exists())
                    b = create('sepB')
                    self.until(lambda: (root / 'sepB-entered').exists())
                    d = create('sepD')
                    self.until(lambda: len(worker.separation_gate.waiters) == 1)
                    self.assertIn('背景音分离', store.get(d)['progress']['message'])
                    c = create('mediaC')
                    self.until(lambda: store.get(c)['status'] == 'completed')
                    self.assertFalse((root / 'sepD-entered').exists())
                    worker.control(a, 'pause')
                    self.until(lambda: (root / 'sepD-entered').exists())
                    (root / 'release').touch()
                    self.until(lambda: store.get(b)['status'] == 'completed')
                    self.until(lambda: store.get(d)['status'] == 'completed')
                    self.assertEqual(store.get(a)['status'], 'paused')
                finally:
                    (root / 'release').touch()
                    worker.shutdown()
                    thread.join(5)

    def test_completed_remote_recovers_missing_local_path_before_download_queue(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source = root / 'episode.mp4'
            source.write_bytes(b'material')
            store = service.Store(root / 'data')
            task = store.create(dict(resourceName='recover', shareText='https://pan.baidu.com/s/test', noUpload=True))
            store.update(task['id'], remote_id='completed-remote')
            client = type('Client', (), {'call': lambda self, route: {
                'status': 'completed', 'result': {'localPath': str(source)}}})()
            worker = service.Worker(store, client_factory=lambda base: client)
            with patch.object(worker, 'download') as download, patch.object(worker, 'run_pipeline') as run:
                worker.execute(store.claim())
            download.assert_not_called()
            self.assertEqual(run.call_args.args[1], source)
            self.assertEqual(store.get(task['id'])['local_path'], str(source))

    def test_desktop_queue_children_keep_desktop_hooks_and_shared_stage_slots(self):
        import desktop_bridge
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            store = service.Store(root / 'data')
            source = root / 'episode.mp4'
            source.write_bytes(b'material')
            task = store.create(dict(resourceName='desktop', shareText='https://pan.baidu.com/s/test', noUpload=True))
            store.update(task['id'], local_path=str(source))
            parent = desktop_bridge.DesktopWorker(store)
            observed = []
            def run(child, current, local):
                observed.append(child)
            with patch.object(desktop_bridge.DesktopWorker, 'run_pipeline', run), patch.object(desktop_bridge.DesktopWorker, 'cleanup_finished_task'):
                thread = threading.Thread(target=parent.loop)
                thread.start()
                try:
                    self.until(lambda: store.get(task['id'])['status'] == 'completed')
                    self.assertIsInstance(observed[0], desktop_bridge.DesktopWorker)
                    self.assertIs(observed[0].separation_gate, parent.separation_gate)
                    self.assertIs(observed[0].download_gate, parent.download_gate)
                finally:
                    parent.shutdown()
                    thread.join(5)
