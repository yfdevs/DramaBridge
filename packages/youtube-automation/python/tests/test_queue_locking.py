import os
import sqlite3
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import storage_cleanup
from web_service import Store


class QueueLockTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.store = Store(self.root / 'data')
        self.cache = self.root / 'work' / 'merge' / 'video.mp4'
        self.cache.parent.mkdir(parents=True)
        self.cache.write_bytes(b'cache')
        os.utime(self.cache, (1_600_000_000, 1_600_000_000))
        self.cleanup = storage_cleanup.StorageCleanup(self.store, self.root)

    def test_inventory_allows_writes_and_rechecks_new_tasks_before_removal(self):
        inventory = storage_cleanup.inventory

        def scan(path):
            with closing(sqlite3.connect(self.store.path, timeout=.1)) as db, db:
                db.execute('BEGIN IMMEDIATE')
            self.store.create(dict(resourceName='new', shareText='https://pan.baidu.com/s/test', noUpload=True))
            return inventory(path)

        with patch.object(storage_cleanup, 'inventory', scan):
            result = self.cleanup.scan(clean=True)
        self.assertTrue(result['errors'])
        self.assertTrue(self.cache.exists())

    def test_unchanged_cache_can_still_be_removed(self):
        self.assertEqual(self.cleanup.scan()['work']['eligibleBytes'], 5)
        self.assertEqual(self.cleanup.scan(clean=True)['removedFiles'], 1)
        self.assertFalse(self.cache.exists())

    def test_parallel_log_writes_are_recorded_once(self):
        task = self.store.create(dict(resourceName='job', shareText='https://pan.baidu.com/s/test', noUpload=True))
        with ThreadPoolExecutor(max_workers=12) as pool:
            list(pool.map(lambda i: self.store.log(task['id'], f'{i}\n'), range(80)))
        self.assertCountEqual(self.store.get(task['id'])['logs'].splitlines(), map(str, range(80)))

    def test_external_writer_releases_on_second_attempt(self):
        attempts = []
        connect = sqlite3.connect
        with closing(connect(self.store.path)) as other:
            other.execute('BEGIN IMMEDIATE')

            def trace(sql):
                if sql == 'BEGIN IMMEDIATE':
                    attempts.append(sql)
                    if len(attempts) == 2:
                        other.rollback()

            def short_timeout(path, timeout):
                db = connect(path, timeout=.01)
                db.set_trace_callback(trace)
                return db

            with patch.object(sqlite3, 'connect', short_timeout):
                self.store.save_settings({'paused': True})
        self.assertEqual(len(attempts), 2)
        self.assertTrue(self.store.settings()['paused'])
