import sqlite3
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from desktop_bridge import DesktopStore, call_parent, dispatch_pipe_api
from pipeline_failure import can_retry_task, describe_failure


class DesktopPipeTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.store = DesktopStore(Path(self.directory.name) / 'data', {'proxy': '', 'paused': True})
        self.server = SimpleNamespace(store=self.store, server_port=12345,
                                      authorization=SimpleNamespace(status=lambda: {'status': 'idle'}))

    def tearDown(self):
        self.directory.cleanup()

    def api(self, method, route, body=None):
        return dispatch_pipe_api(self.server, {'method': method, 'route': route, 'body': body})

    def test_same_account_handlers_keep_validation_and_unicode(self):
        status, account = self.api('POST', '/api/accounts', {'name': '温暖漫剧场'})
        self.assertEqual(status, 201)
        self.assertEqual(account['name'], '温暖漫剧场')
        self.assertEqual(self.api('POST', '/api/accounts', {'name': '温暖漫剧场'})[0], 400)
        self.assertEqual(self.api('POST', '/api/accounts/' + account['id'], {'name': '新名称'})[0], 200)
        self.assertEqual(self.api('GET', '/api/accounts')[1]['accounts'][-1]['name'], '新名称')

    def test_internal_pipe_cannot_reach_admin_paths_or_external_urls(self):
        for method, route in [('POST', '/api/service/stop'), ('POST', '/api/storage/cleanup'),
                              ('GET', '/api/oauth/callback'), ('GET', 'http://example.com/api/tasks'),
                              ('GET', '/api/tasks/../../storage'), ('GET', '/api/tasks?x=1'),
                              ('DELETE', '/api/accounts')]:
            self.assertEqual(self.api(method, route)[0], 403)

    def test_invalid_and_oversized_bodies_remain_client_errors(self):
        self.assertEqual(self.api('POST', '/api/accounts', 'not-an-object')[0], 400)
        self.assertEqual(self.api('POST', '/api/accounts', {'name': 'x' * 70000})[0], 400)

    def test_database_locks_remain_database_errors_in_both_directions(self):
        with patch.object(self.store, 'connect', side_effect=sqlite3.OperationalError('database is locked')):
            for method, body in [('GET', None), ('POST', {'name': 'test'})]:
                status, value = self.api(method, '/api/accounts', body)
                self.assertEqual(status, 503)
                self.assertIn('database is locked', value['error'])
                self.assertNotIn('Google', value['error'])

    def test_netdisk_timeouts_identify_the_operation_without_exposing_request_data(self):
        with patch('desktop_bridge.emit'):
            for suffix, label in [('', '查询下载进度'), ('/resume', '继续下载'), ('/retry', '重试下载')]:
                payload = {'path': '/baidu-netdisk/downloads/old-id' + suffix, 'body': {'shareText': 'secret'}}
                with self.assertRaises(RuntimeError) as caught:
                    call_parent('netdisk', payload, timeout=0)
                failure = describe_failure(caught.exception, 'downloading')
                self.assertEqual(failure['code'], 'NETDISK_BRIDGE_TIMEOUT')
                self.assertIn(label, failure['detail'])
                self.assertNotIn('secret', failure['detail'])
                self.assertTrue(can_retry_task(failure, 'browser'))


if __name__ == '__main__':
    unittest.main()
