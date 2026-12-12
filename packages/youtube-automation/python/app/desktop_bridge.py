"""Electron-owned lifecycle/configuration and authenticated loopback API.

Only task records and OAuth credentials are persisted by Python. Business
settings are supplied on stdin and saved through Electron's electron-store.
"""
import hmac
import importlib.util
import json
import io
import re
import sqlite3
import shutil
import signal
import subprocess
import sys
import threading
import uuid
from email.message import Message
from http.server import ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

import web_service as vox
from task_workspaces import TaskWorkspaces, MIN_FREE, CRITICAL_FREE

_write_lock = threading.Lock()
_pending_lock = threading.Lock()
_pending = {}
_protocol_output = None


def emit(value):
    with _write_lock:
        try:
            stream = _protocol_output or sys.stdout
            stream.write(json.dumps(value, ensure_ascii=False) + '\n')
            stream.flush()
        except (BrokenPipeError, OSError):
            pass


def call_parent(kind, payload, timeout=35):
    request_id = uuid.uuid4().hex
    event = threading.Event()
    holder = {}
    with _pending_lock:
        _pending[request_id] = (event, holder)
    try:
        emit({'kind': kind, 'id': request_id, 'payload': payload})
        if not event.wait(timeout):
            if kind == 'netdisk':
                operation = payload['path'].split('?', 1)[0].rsplit('/', 1)[-1]
                label = {'pause': '暂停下载', 'resume': '继续下载', 'retry': '重试下载',
                         'status': '检查网盘连接', 'start': '启动网盘连接', 'downloads': '提交下载'}.get(
                             operation, '查询下载进度')
                raise RuntimeError(f'[NETDISK_BRIDGE_TIMEOUT] {label}时，桌面端在 {timeout} 秒内未返回结果')
            raise RuntimeError('桌面桥接请求超时，请检查 DramaBridge 服务')
        if holder.get('error'):
            raise RuntimeError(holder['error'])
        return holder.get('value')
    finally:
        with _pending_lock:
            _pending.pop(request_id, None)


def media_available(name):
    executable = shutil.which(name)
    if not executable:
        return False
    try:
        return subprocess.run([executable, "-version"], stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL, timeout=10,
                              **vox.hidden_process_options()).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


def environment_status(detailed=False):
    modules = {}
    for name in ('demucs', 'numpy', 'googleapiclient', 'google_auth_oauthlib', 'socks'):
        try:
            modules[name] = importlib.util.find_spec(name) is not None
        except (ImportError, ValueError):
            modules[name] = False
    ffmpeg, ffprobe = media_available('ffmpeg'), media_available('ffprobe')
    result = {'python': sys.version.split()[0], 'executable': sys.executable,
            'compatible': sys.version_info >= (3, 10),
            'modules': modules, 'ffmpeg': ffmpeg, 'ffprobe': ffprobe,
            'ready': sys.version_info >= (3, 10) and all(modules.values())
                     and ffmpeg and ffprobe}
    if detailed:
        from acceleration import runtime_probe
        result['acceleration'] = runtime_probe()
    return result


class DesktopStore(vox.Store):
    def __init__(self, directory, settings):
        super().__init__(directory)
        self.desktop_settings = {**vox.DEFAULTS, **settings}
        self.settings_lock = threading.RLock()

    def settings(self):
        with self.settings_lock:
            return dict(self.desktop_settings)

    def save_settings(self, values):
        with self.settings_lock:
            # The URL is a compatibility label only: no HTTP Netdisk server is used.
            values = {key: value for key, value in values.items() if key != 'netdiskUrl'}
            persisted = {key: value for key, value in values.items() if key in ('proxy', 'paused')}
            if persisted:
                call_parent('settings', persisted)
            self.desktop_settings.update(values)
            return dict(self.desktop_settings)

    def create(self, body):
        if not environment_status()['ready']:
            raise ValueError('Python 处理环境尚未就绪，请在 YouTube 配置中准备依赖及 FFmpeg')
        return super().create(body)


class DesktopNetdisk:
    def __init__(self, _base=None):
        pass

    def call(self, path, payload=None):
        return call_parent('netdisk', {'path': path, 'body': payload})


class DesktopWorker(vox.Worker):
    def __init__(self, store, client_factory=DesktopNetdisk, poll_seconds=3):
        super().__init__(store, client_factory, poll_seconds)
        self.workspaces = TaskWorkspaces(store, vox.ROOT)
        self.disk_failure = threading.Event()

    def execute(self, task):
        try:
            return super().execute(task)
        finally:
            self.cleanup_finished_task(task)

    def check_browser_credentials(self, task):
        call_parent('browser', dict(action='check', taskId=task['id'],
                                   accountId=task['payload'].get('accountId', 'default')), timeout=180)

    def apply_browser_rights(self, task, video_id):
        result = self.store.get(task['id']).get('result') or {}
        episode_title = next((row.get('title') for row in result.get('episodes', [])
                              if row.get('videoUrl') == f'https://youtu.be/{video_id}'), None)
        call_parent('browser', dict(action='rights', contentIdMatching=task['payload'].get('contentIdMatching', False), **({'episodeTitle': episode_title} if episode_title else {}), taskId=task['id'], videoId=video_id,
                                   accountId=task['payload'].get('accountId', 'default')), timeout=420)

    def upload_browser(self, task, request):
        output = Path(request['file']).resolve(strict=True)
        workspace = self.workspaces.path(task['id']).resolve()
        if not output.is_relative_to(workspace) or not output.is_file():
            raise ValueError('上传文件不属于当前任务')
        # Electron independently verifies the file belongs to this task's workspace.
        return call_parent('browser', dict(action='upload', taskId=task['id'],
            accountId=task['payload']['accountId'], upload={**request, 'contentIdMatching': task['payload'].get('contentIdMatching', False), 'rightsManagement': task['payload'].get('rightsManagement', False),
                'episode': task['payload']['mode'] in vox.EPISODE_MODES}), timeout=86400)

    def check_pipeline_space(self):
        if self.disk_failure.is_set():
            raise RuntimeError('磁盘空间不足，已停止处理并清理临时文件')
        self.workspaces.ensure_space()

    def run_pipeline(self, task, local):
        self.disk_failure.clear()
        self.store.update(task['id'], progress={'stage': 'preparing', 'message': '检查磁盘空间和任务缓存'})
        self.store.log(task['id'], '检查磁盘空间和已有缓存\n')
        self.workspaces.scan(clean=True)
        self.check_pipeline_space()
        if local.is_dir():
            videos = (file for file in local.rglob('*') if file.suffix.lower() in
                      {'.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v'} and not file.is_symlink())
            source_bytes = sum(file.stat().st_size for file in videos if file.is_file())
        else:
            source_bytes = local.stat().st_size
        self.workspaces.ensure_space(max(MIN_FREE, source_bytes * 3))
        stopped = threading.Event()

        def monitor():
            while not stopped.wait(2):
                if shutil.disk_usage(vox.ROOT).free < CRITICAL_FREE:
                    self.disk_failure.set()
                    with self.process_lock:
                        self._terminate_locked()
                    return

        thread = threading.Thread(target=monitor, daemon=True)
        thread.start()
        try:
            return super().run_pipeline(task, local)
        except Exception:
            if self.disk_failure.is_set():
                raise RuntimeError('磁盘空间不足，已停止处理并清理临时文件') from None
            raise
        finally:
            stopped.set()
            thread.join(timeout=3)

    def cleanup_finished_task(self, task):
        try:
            result = self.workspaces.clean_task(task['id'], pressure=shutil.disk_usage(vox.ROOT).free < MIN_FREE)
            if result['removedBytes']:
                self.store.log(task['id'], f"临时文件已清理，释放 {result['removedBytes'] / 1024**2:.1f} MB\n")
            for error in result['errors']:
                self.store.log(task['id'], '临时文件清理跳过：' + error + '\n')
        except Exception as error:
            self.store.log(task['id'], '临时文件清理失败：' + str(error) + '\n')


class DesktopHandler(vox.Handler):
    def trusted_request(self):
        if not super().trusted_request():
            return False
        if urlsplit(self.path).path == '/api/oauth/callback':
            return True  # Original OAuth handler verifies the short-lived state.
        return hmac.compare_digest(self.headers.get('X-DramaBridge-Token', ''), self.server.desktop_token)

    def do_GET(self):
        if urlsplit(self.path).path == '/api/environment':
            if not self.trusted_request():
                self.send_json({'error': '无效的桌面桥接凭据'}, 403)
                return
            self.send_json(environment_status(detailed=True))
        else:
            super().do_GET()


class DesktopPipeHandler(DesktopHandler):
    """Run the same API handlers over the private parent/child pipe, without TCP."""
    def __init__(self, server, method, route, body):
        self.server, self.command, self.path = server, method, route
        self.client_address = ('127.0.0.1', 0)
        raw = json.dumps(body, ensure_ascii=False).encode('utf-8')
        self.rfile = io.BytesIO(raw)
        self.headers = Message()
        self.headers['Host'] = f'127.0.0.1:{server.server_port}'
        self.headers['Content-Type'] = 'application/json'
        self.headers['Content-Length'] = str(len(raw))
        self.result = (500, {'error': '本机后台未返回处理结果'})

    def trusted_request(self):
        return True  # Only the inherited parent pipe reaches this adapter.

    def send_json(self, value, status=200):
        self.result = status, value


def dispatch_pipe_api(server, message):
    method, route = message.get('method'), message.get('route')
    reads = r'/api/(?:tasks(?:/[a-f0-9-]+)?|accounts|oauth/status|status|environment)'
    writes = r'/api/(?:tasks(?:/[a-f0-9-]+/(?:retry|cancel|pause|resume|delete))?|accounts(?:/(?:default|[a-f0-9]{32})(?:/delete)?)?|oauth/(?:start|cancel|complete|test)|settings|netdisk/start)'
    if not isinstance(route, str) or method not in ('GET', 'POST') or not re.fullmatch(reads if method == 'GET' else writes, route):
        return 403, {'error': '不支持的 YouTube 进程管道请求'}
    try:
        handler = DesktopPipeHandler(server, method, route, message.get('body'))
        if method == 'GET':
            handler.do_GET()
        else:
            handler.do_POST()
        if handler.result[0] >= 500:
            print(f'进程管道后台请求失败：{method} {route}：{handler.result[1]}', file=sys.stderr, flush=True)
        return handler.result
    except sqlite3.OperationalError as error:
        print(f'本机任务数据库请求失败：{route}：{error}', file=sys.stderr, flush=True)
        return 503, {'error': f'本机任务数据库暂时不可用：{error}。请查看实时日志，等待当前数据库操作结束后重试。'}
    except Exception as error:
        print(f'进程管道请求失败：{route}：{type(error).__name__}: {error}', file=sys.stderr, flush=True)
        return 500, {'error': f'本机后台处理失败：{type(error).__name__}: {error}'}


def serve(config):
    root = Path(config['root']).resolve()
    if root != vox.ROOT.resolve():
        raise ValueError('Python 工作目录必须与注入的数据目录一致')
    vox.prepare_layout(root)
    (root / 'data').mkdir(parents=True, exist_ok=True)
    lock = vox.InstanceLock(root / 'data' / 'worker.lock')
    try:
        store = DesktopStore(root / 'data', config['settings'])
    except BaseException:
        lock.file.close()
        raise
    vox.Netdisk = DesktopNetdisk
    vox.Worker = DesktopWorker
    server = ThreadingHTTPServer(('127.0.0.1', 0), DesktopHandler)
    server.daemon_threads = True
    server.desktop_token = config['token']
    server.store = store
    server.worker = DesktopWorker(store)
    server.cleanup = TaskWorkspaces(store, root)
    server.authorization = vox.Authorization(root, server.server_port, vox.save_authorization,
        lambda: store.settings()['proxy'], account_saver=lambda account_id, content:
        vox.save_authorization('token', content, store.account_token_path(account_id)))
    server.worker.authorization = server.authorization
    worker_thread = threading.Thread(target=server.worker.loop, daemon=True)
    worker_thread.start()
    cleanup_thread = threading.Thread(target=server.cleanup.loop, daemon=True)
    cleanup_thread.start()
    api_slots = threading.BoundedSemaphore(16)
    stopping = threading.Event()

    def answer_api(message):
        try:
            status, value = (503, {'error': 'YouTube 后台正在停止，请稍后重试'}) if stopping.is_set() else dispatch_pipe_api(server, message)
            emit({'kind': 'api-result', 'id': message['id'], 'status': status, 'value': value})
        finally:
            api_slots.release()

    def stop():
        stopping.set()
        server.worker.stop.set()
        server.cleanup.stop.set()
        server.authorization.cancel()
        threading.Thread(target=server.shutdown, daemon=True).start()

    def read_parent():
        try:
            for line in sys.stdin:
                message = json.loads(line)
                if message.get('kind') == 'stop':
                    break
                if message.get('kind') == 'api':
                    request_id = message.get('id')
                    if not isinstance(request_id, str) or not re.fullmatch(r'[a-f0-9]{32}', request_id):
                        continue
                    if api_slots.acquire(blocking=False):
                        threading.Thread(target=answer_api, args=(message,), daemon=True).start()
                    else:
                        emit({'kind': 'api-result', 'id': request_id, 'status': 503,
                              'value': {'error': 'YouTube 本机后台正在处理其他请求，请稍后重试'}})
                    continue
                if message.get('kind') == 'browser-progress':
                    task = store.get(message.get('taskId'))
                    if task and task['status'] in {'processing', 'uploading'} and task['payload'].get('uploadMethod') == 'browser':
                        previous = task.get('progress') or {}
                        progress = {**previous, 'stage': 'uploading', 'percent': message.get('percent'), 'message': message.get('message', '')}
                        from episode_progress import update_episode_result
                        store.update(task['id'], status='uploading', progress=progress,
                            result=update_episode_result(task.get('result'), progress))
                    continue
                with _pending_lock:
                    item = _pending.get(message.get('id'))
                if item:
                    item[1].update(message)
                    item[0].set()
        finally:
            with _pending_lock:
                for event, holder in _pending.values():
                    holder['error'] = 'DramaBridge 已关闭桌面桥接'
                    event.set()
            stop()

    reader = threading.Thread(target=read_parent, daemon=True)
    reader.start()
    signal.signal(signal.SIGTERM, lambda *_: stop())
    signal.signal(signal.SIGINT, lambda *_: stop())
    print(f'YouTube 后台初始化：内部通信=进程管道，授权回调端口={server.server_port}，任务数据库={store.path}', file=sys.stderr, flush=True)
    emit({'kind': 'ready', 'port': server.server_port, 'apiTransport': 'stdio-v1'})
    try:
        server.serve_forever(poll_interval=0.2)
    finally:
        server.worker.shutdown()
        server.cleanup.stop.set()
        cleanup_thread.join(timeout=5)
        worker_thread.join(timeout=20)
        server.server_close()
        lock.file.close()


if __name__ == '__main__':
    _protocol_output = sys.stdout
    sys.stdout = sys.stderr  # Human logs must never corrupt protocol JSON frames.
    try:
        if '--check' in sys.argv:
            emit({'kind': 'environment', 'value': environment_status(detailed=True)})
        else:
            serve(json.loads(sys.stdin.readline()))
    except Exception as exc:
        emit({'kind': 'error', 'error': str(exc)})
        raise SystemExit(1)
