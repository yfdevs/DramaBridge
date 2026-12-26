import io
import json
import sys
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import upload_to_youtube as pipeline
import web_service
from pipeline_failure import PipelineFailure, PREFIX, parse_failure


class SeparationCrashTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.wav = self.root / '全集.wav'
        self.wav.touch()
        self.crash = (3221226505, '退出码=3221226505 (0xC0000409)', '')

    def test_crash_keeps_worker_exit_code_in_queue_and_logs(self):
        with patch.object(pipeline, 'run_separation_worker', return_value=self.crash) as run:
            with self.assertRaises(PipelineFailure) as error:
                pipeline.separate_vocals(self.wav, self.root, fast=True)
        run.assert_called_once()
        self.assertIn('--fast', run.call_args.args[0])
        self.assertNotIn('CPU', error.exception.failure['reason'])
        frame = PREFIX + json.dumps(error.exception.failure)
        self.assertEqual(parse_failure(frame)['code'], 'DEMUCS_FAST_FAIL')
        app = self.root / 'app'
        app.mkdir()
        (app / 'upload_to_youtube.py').write_text(
            'print(\'DRAMAVOX_EVENT {"stage":"separating","timing":"start"}\')\n'
            f'print({frame!r})\nraise SystemExit(1)\n', encoding='utf8')
        store = web_service.Store(self.root / 'data')
        store.create(dict(resourceName='test', shareText='https://pan.baidu.com/s/test', mode='merge', noUpload=True))
        task = store.claim()
        worker = web_service.Worker(store)
        with patch.object(web_service, 'ROOT', self.root), redirect_stderr(io.StringIO()) as logs:
            with self.assertRaises(PipelineFailure) as raised:
                worker.run_pipeline(task, self.root)
            worker.fail_attempt(task, raised.exception)
        failure = store.get(task['id'])['progress']['failure']
        self.assertEqual(failure['exitCode'], 3221226505)
        self.assertEqual(failure['stage'], 'separating')
        self.assertIn(task['id'], logs.getvalue())
        self.assertIn('YouTube:ERROR', logs.getvalue())
        self.assertIn('DEMUCS_FAST_FAIL', logs.getvalue())

    def test_real_stderr_preserves_progress_and_redacts_failure(self):
        cmd = [sys.executable, '-c', "import sys; print('20%|abc', file=sys.stderr); "
               "print('MemoryError: token=private', file=sys.stderr); sys.exit(2)"]
        with redirect_stdout(io.StringIO()) as output:
            result = pipeline.run_separation_worker(cmd)
        self.assertNotIn('private', output.getvalue())
        self.assertIn('20%', output.getvalue())
        self.assertEqual(result[0], 2)
        self.assertNotIn('private', result[2])
        self.assertNotIn('20%', result[2])
        with patch.object(pipeline, 'run_separation_worker', return_value=result) as run:
            with self.assertRaises(PipelineFailure) as error:
                pipeline.separate_vocals(self.wav, self.root)
        run.assert_called_once()
        self.assertEqual(error.exception.failure['code'], 'OUT_OF_MEMORY')


    @unittest.skipUnless(sys.platform == 'win32', 'Windows process exit status')
    def test_native_exit_without_retry(self):
        script = self.root / 'separation_worker.py'
        script.write_text('import sys; sys.exit(-1073740791)', encoding='utf8')
        with patch.object(pipeline, '__file__', str(script)), redirect_stdout(io.StringIO()) as logs:
            with self.assertRaises(PipelineFailure) as error:
                pipeline.separate_vocals(self.wav, self.root)
        self.assertEqual(error.exception.failure['exitCode'], 3221226505)
        self.assertEqual(logs.getvalue().count('3221226505 (0xC0000409)'), 1)
